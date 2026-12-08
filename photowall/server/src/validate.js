'use strict';

/**
 * validate.js — 文本/标题校验 + 文件 magic number 校验
 *
 * 硬约束：不信任扩展名与 Content-Type，只认文件头魔数（plan.md §6 图片管线）。
 */

const MB = 1024 * 1024;

class ValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** 投稿正文：必填、trim 后非空、≤ textMax 个 UTF-16 码元（emoji 代理对计 2，符合 JS 长度直觉） */
function validateText(raw, textMax) {
  if (typeof raw !== 'string') {
    throw new ValidationError('bad_request', '缺少投稿文字（text 字段必填）');
  }
  const text = raw.trim();
  if (text.length === 0) {
    throw new ValidationError('bad_request', '投稿文字不能为空');
  }
  if (text.length > textMax) {
    throw new ValidationError('bad_request', `投稿文字不能超过 ${textMax} 字`);
  }
  return text;
}

/** 标题：选填、trim、≤ titleMax 字；空串归一为 null */
function validateTitle(raw, titleMax) {
  if (raw == null) return null;
  if (typeof raw !== 'string') {
    throw new ValidationError('bad_request', '标题字段类型非法');
  }
  const title = raw.trim();
  if (title.length === 0) return null;
  if (title.length > titleMax) {
    throw new ValidationError('bad_request', `标题不能超过 ${titleMax} 字`);
  }
  return title;
}

function bytesEqual(buf, offset, magic) {
  if (buf.length < offset + magic.length) return false;
  for (let i = 0; i < magic.length; i += 1) {
    if (buf[offset + i] !== magic[i]) return false;
  }
  return true;
}

function asciiAt(buf, offset, word) {
  if (buf.length < offset + word.length) return false;
  for (let i = 0; i < word.length; i += 1) {
    if (buf[offset + i] !== word.charCodeAt(i)) return false;
  }
  return true;
}

/** RIFF 容器内 FourCC（WebP/AVIF 共用 RIFF....WEBP/ftyp 结构）。
 *  品牌大小写按规范惯例：WebP 品牌大写（WEBP/VP8），AVIF/HEIC 实际文件多为小写（avif/mif1），统一大写归一比较。 */
const RIFF_BRANDS = new Set(['AVIF', 'AVIS', 'HEIC', 'HEIX', 'MIF1', 'HEVC', 'HEIN']);

/**
 * magic number 白名单嗅探（JPG/PNG/WebP/AVIF/GIF，plan.md §3 错误契约 415）。
 * 返回 mime 或 null（不在白名单）。
 */
function sniffImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 3) return null;

  if (bytesEqual(buf, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg'; // JPEG
  if (bytesEqual(buf, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'; // PNG
  if (asciiAt(buf, 0, 'GIF8')) return 'image/gif'; // GIF87a/GIF89a
  if (asciiAt(buf, 0, 'RIFF') && asciiAt(buf, 8, 'WEBP')) return 'image/webp'; // WebP
  if (asciiAt(buf, 4, 'ftyp')) {
    const brand = buf.slice(8, 12).toString('latin1').toUpperCase();
    if (RIFF_BRANDS.has(brand)) return 'image/avif';
  }
  return null;
}

/** 原始文件名转义存储：仅保留 basename、去控制字符/路径分隔符、限长（仅展示用，前端仍 textContent 双保险） */
function sanitizeOrigName(name, maxLen = 200) {
  if (typeof name !== 'string') return null;
  // 取 basename（跨平台：兼容 \ 与 /）
  const base = name.replace(/\\/g, '/').split('/').pop() || '';
  // 去控制字符与零宽/BOM/换行类字符
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029\ufeff]/g, '')
    .trim();
  const limited = cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
  return limited.length > 0 ? limited : null;
}

module.exports = {
  ValidationError,
  validateText,
  validateTitle,
  sniffImageMime,
  sanitizeOrigName,
};
