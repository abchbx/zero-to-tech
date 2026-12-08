'use strict';

/**
 * upload.js — multipart 上传管线（plan.md §6）
 *
 * 顺序：multipart 字段解析 → 文本/标题校验 → 速率/配额 → 容量 →
 * magic number 校验（不信任扩展名/Content-Type）→ sharp 重编码 + 缩略图 + 剥 EXIF →
 * 随机 UUID 文件名落盘 → 路径入库。
 *
 * 硬约束：**永不落盘原始字节**（决策 D6）；EXIF/GPS 在重编码时天然剥离（webp 输出不带元数据）。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');
const { ValidationError, sniffImageMime, sanitizeOrigName } = require('./validate');

const THUMB_MAX_EDGE = 600;

/**
 * F5 像素炸弹预检：仅解析容器头部（不整图解码），提取声明的 width×height。
 * 伪造的「header-only」高像素图（如 40000×40000 PNG，无 IDAT）sharp.metadata 会直接
 * 抛「corrupt header」而拿不到尺寸，故必须先做头部解析；解析不到尺寸返回 null。
 * @param {Buffer} buf
 * @param {string|null} mime sniffImageMime 结果
 * @returns {{width:number,height:number}|null}
 */
function probeDims(buf, mime) {
  if (!buf || buf.length < 12) return null;
  switch (mime) {
    case 'image/png': {
      // PNG 签名 8B + IHDR 长度 4B + 'IHDR' 4B + 宽 4B + 高 4B
      if (buf.length < 24) return null;
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    case 'image/gif': {
      // GIF8 头 6B + 逻辑屏幕宽高各 2B（小端）
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    case 'image/jpeg': {
      // 扫描标记段找 SOF0–SOE（不含 DHT/CAC 段），读帧头宽高
      let off = 2;
      while (off + 9 < buf.length) {
        if (buf[off] !== 0xff) return null;
        const marker = buf[off + 1];
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
        }
        const segLen = buf.readUInt16BE(off + 2);
        if (segLen < 2) return null;
        off += 2 + segLen;
      }
      return null;
    }
    case 'image/webp': {
      const fourCC = buf.toString('ascii', 12, 16);
      // RIFF 头 12B（'RIFF'+size+'WEBP'），chunk 头 8B（fourCC+chunkSize），chunk 数据自 20 起
      if (fourCC === 'VP8 ') {
        if (buf.length < 30) return null;
        // VP8 帧：3B frame tag + 3B start code(9d 01 2a)@23-25 + 宽 LE16@26-27 + 高 LE16@28-29
        return {
          width: buf.readUInt16LE(26) & 0x3fff,
          height: buf.readUInt16LE(28) & 0x3fff,
        };
      }
      if (fourCC === 'VP8L') {
        if (buf.length < 25) return null;
        // VP8L：1B 签名 0x2f@20 + LE32@21（低 14bit=宽-1，高 14bit=高-1）
        const word = buf.readUInt32LE(21);
        return {
          width: 1 + (word & 0x3fff),
          height: 1 + ((word >>> 14) & 0x3fff),
        };
      }
      if (fourCC === 'VP8X') {
        if (buf.length < 30) return null;
        // VP8X：1B flags@20 + 3B reserved@21-23 + 画布宽-1 LE24@24-26 + 高-1 LE24@27-29
        const b = buf;
        const w = 1 + ((b[24] | (b[25] << 8) | (b[26] << 16)) >>> 0);
        const h = 1 + ((b[27] | (b[28] << 8) | (b[29] << 16)) >>> 0);
        return { width: w, height: h };
      }
      return null;
    }
    case 'image/avif':
    case 'image/heif': {
      // ISOBMFF：定位 'ispe' fourcc（box 起点 = off-4），宽/高在 box 头 8B 之后
      const scanLen = Math.min(buf.length, 64 * 1024);
      for (let off = 4; off + 12 < scanLen; off += 1) {
        if (buf.toString('ascii', off, off + 4) !== 'ispe') continue;
        // fourcc@off → version/flags@off+4 → 宽@off+8 → 高@off+12
        return { width: buf.readUInt32BE(off + 8), height: buf.readUInt32BE(off + 12) };
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * 图片处理：重编码（webp q82）+ 缩略图（≤600px webp）+ 剥 EXIF。
 * 返回 { imagePath, thumbPath }（站内 URL 路径）。
 * @param {Buffer} buf 原始上传字节（仅在内存中，不落盘）
 * @param {object} opts { uploadDir, thumbDir, pixelMax } pixelMax=最大像素数（默认 8000 万，F5 像素炸弹闸门）
 */
async function processImage(buf, { uploadDir, thumbDir, pixelMax = 80_000_000 }) {
  const mime = sniffImageMime(buf);
  if (mime === null) {
    throw new ValidationError('unsupported_type', '只支持 JPG/PNG/WebP/AVIF/GIF 图片');
  }

  // F5 像素炸弹闸门（§4.2 步骤 4–5）：
  // ① 头部预检（probeDims）：伪造的 header-only 高像素图（sharp.metadata 会抛
  //    corrupt header 而拿不到尺寸）在此直接 413，绝不进 sharp 解码；
  // ② sharp.metadata 二次验证：解码失败 → 415；width×height 超像素上限 → 413。
  // 两道闸门均在重编码前拦截。
  const probe = probeDims(buf, mime);
  if (probe && probe.width * probe.height > pixelMax) {
    throw new ValidationError(
      'too_large',
      `图片像素超出上限（最大 ${Math.round(pixelMax / 1e6)} 百万像素），请压缩后再试`,
    );
  }

  let meta;
  try {
    meta = await sharp(buf).metadata();
  } catch {
    throw new ValidationError('unsupported_type', '只支持 JPG/PNG/WebP/AVIF/GIF 图片');
  }
  if (!meta.width || !meta.height || meta.width * meta.height > pixelMax) {
    throw new ValidationError(
      'too_large',
      `图片像素超出上限（最大 ${Math.round(pixelMax / 1e6)} 百万像素），请压缩后再试`,
    );
  }

  const id = crypto.randomUUID();
  fs.mkdirSync(uploadDir, { recursive: true });
  fs.mkdirSync(thumbDir, { recursive: true });

  // sharp.rotate() 按 EXIF 方向摆正；输出 webp 不携带任何元数据（EXIF/GPS 剥离）
  const imageFile = path.join(uploadDir, `${id}.webp`);
  const thumbFile = path.join(thumbDir, `${id}.webp`);

  await sharp(buf).rotate().webp({ quality: 82 }).toFile(imageFile);
  await sharp(buf)
    .rotate()
    .resize({ width: THUMB_MAX_EDGE, height: THUMB_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 78 })
    .toFile(thumbFile);

  return {
    imagePath: `/uploads/${id}.webp`,
    thumbPath: `/uploads/thumbs/${id}.webp`,
    origName: null, // 由调用方单独 sanitize 后传入
  };
}

/**
 * 解析 multipart：收集 text/title 字段与首个 image 文件。
 * multipart limits.fileSize 已由插件在解析期强制（超限抛 413），此处再做一道显式大小断言。
 */
async function collectMultipart(request, fileMaxBytes) {
  const parts = request.parts();
  const fields = {};
  let file = null;
  try {
    for await (const part of parts) {
      if (part.type === 'file') {
        if (file !== null) {
          // 只接受一个图片字段；多余文件字段直接拒绝
          throw new ValidationError('bad_request', '一次只能上传一张图片');
        }
        const buf = await part.toBuffer();
        if (buf.length > fileMaxBytes) {
          throw new ValidationError('too_large', '图片太大了，请压缩到 10MB 以内');
        }
        file = {
          buf,
          origName: part.filename,
        };
      } else if (part.type === 'field') {
        const key = part.fieldname;
        if (key === 'text' || key === 'title') {
          fields[key] = part.value == null ? '' : part.value.toString('utf8');
        }
        // 未知字段忽略（宽容解析）
      }
    }
  } catch (err) {
    // 消费剩余部分，避免连接悬挂
    try {
      for await (const p of parts) { /* drain */ if (p.type === 'file') await p.toBuffer(); }
    } catch { /* 忽略排空错误 */ }
    throw err;
  }
  return { fields, file };
}

module.exports = { processImage, collectMultipart, sanitizeOrigName, probeDims };
