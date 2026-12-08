'use strict';

// upload.test.js — F5 像素炸弹闸门 / F6 XFF 限流键接线 / F7 CSP 条件化（t11 部署前安全修复）

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const sharp = require('sharp');

const { loadConfig } = require('../src/config');
const { buildApp } = require('../src/index');

const BOUNDARY = '----pwupboundary42';

function makeEnv(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-up-'));
  return loadConfig({
    PHOTOWALL_ROOT: root,
    PHOTOWALL_RATE_PER_MIN: '1000',
    PHOTOWALL_QUOTA_PER_DAY: '1000',
    PHOTOWALL_GLOBAL_PER_DAY: '1000',
    ...overrides,
  });
}

async function withApp(env, fn) {
  const built = await buildApp({ config: env });
  try {
    return await fn(built.app, built.config);
  } finally {
    await built.app.close();
  }
}

function multipartBody({ fields = {}, file = null }) {
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) {
    chunks.push(Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
    ));
  }
  if (file) {
    chunks.push(Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.name}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
    ));
    chunks.push(file.buf);
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return Buffer.concat(chunks);
}

function postInject(app, body, headers = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/posts',
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}`, ...headers },
    payload: body,
  });
}

/** 伪造高像素 PNG：仅 PNG 签名 + IHDR（声明 40000×40000），无 IDAT —— 解压后 <1KB */
function fakeHugePng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  const typeAndData = Buffer.concat([Buffer.from('IHDR'), ihdr]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typeAndData) >>> 0, 0);
  const ihdrChunk = Buffer.concat([
    (() => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(13, 0);
      return len;
    })(),
    typeAndData,
    crc,
  ]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdrChunk]);
}

// ---------- F5 像素炸弹闸门 ----------

test('F5：伪造 40000×40000 PNG（小体积像素炸弹）→ 413 too_large，不进 sharp 解码', async () => {
  const bomb = fakeHugePng(40000, 40000);
  assert.ok(bomb.length < 1024, '伪造 PNG 应远小于 1MB');
  await withApp(makeEnv(), async (app) => {
    const res = await postInject(app, multipartBody({
      fields: { text: '像素炸弹' },
      file: { field: 'image', name: 'bomb.png', contentType: 'image/png', buf: bomb },
    }));
    assert.equal(res.statusCode, 413);
    assert.equal(res.json().error.code, 'too_large');
    assert.match(res.json().error.message, /像素/);
  });
});

test('F5：sharp.metadata 断言 width×height≤8000万 生效（边界 8945×8944 拒绝）', async () => {
  const { probeDims } = require('../src/upload');
  const over = probeDims(fakeHugePng(8945, 8945), 'image/png');
  assert.deepEqual(over, { width: 8945, height: 8945 });
  assert.ok(over.width * over.height > 80_000_000, '8945²=80,010,304 应超 8000 万');

  await withApp(makeEnv(), async (app) => {
    const rejected = await postInject(app, multipartBody({
      fields: { text: '超限' },
      file: { field: 'image', name: 'over.png', contentType: 'image/png', buf: fakeHugePng(8945, 8945) },
    }));
    assert.equal(rejected.statusCode, 413);
    assert.equal(rejected.json().error.code, 'too_large');
  });
});

test('F5：合法大图（≤8000万像素）正常通过并落盘重编码', async () => {
  await withApp(makeEnv(), async (app, config) => {
    const big = await sharp({
      create: { width: 4000, height: 5000, channels: 3, background: '#2255aa' },
    }).png().toBuffer();
    const res = await postInject(app, multipartBody({
      fields: { text: '合法大图' },
      file: { field: 'image', name: 'big.png', contentType: 'image/png', buf: big },
    }));
    assert.equal(res.statusCode, 201);
    assert.ok(res.json().post.image_url.endsWith('.webp'));
    const onDisk = fs.readFileSync(path.join(config.uploadDir, path.basename(res.json().post.image_url)));
    const meta = await sharp(onDisk).metadata();
    assert.equal(meta.width, 4000);
    assert.equal(meta.height, 5000);
  });
});

test('F5：magic 通过但解码失败 → 415 unsupported_type', async () => {
  await withApp(makeEnv(), async (app) => {
    // 真实 JPEG 截断：魔数 + SOF 头（声明 32×32，过像素闸门）+ IDAT 缺失 → sharp 解码失败
    const real = await sharp({
      create: { width: 32, height: 32, channels: 3, background: '#00ff00' },
    }).jpeg().toBuffer();
    const broken = real.slice(0, Math.floor(real.length * 0.5));
    const res = await postInject(app, multipartBody({
      fields: { text: '坏图' },
      file: { field: 'image', name: 'broken.jpg', contentType: 'image/jpeg', buf: broken },
    }));
    assert.equal(res.statusCode, 415);
    assert.equal(res.json().error.code, 'unsupported_type');
  });
});

// ---------- F7 upgrade-insecure-requests 条件化 ----------

test('F7：分支 B（默认 http 直连）CSP 不含 upgrade-insecure-requests', async () => {
  await withApp(makeEnv(), async (app) => {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    assert.ok(res.headers['content-security-policy']);
    assert.ok(!res.headers['content-security-policy'].includes('upgrade-insecure-requests'),
      '分支 B 纯 http 直连不应注入 upgrade-insecure-requests');
    assert.ok(res.headers['content-security-policy'].includes("script-src 'self'"));
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  });
});

test('F7：分支 A（PHOTOWALL_UPGRADE_INSECURE=true 公网 https 场景）CSP 含 upgrade-insecure-requests', async () => {
  await withApp(makeEnv({ PHOTOWALL_UPGRADE_INSECURE: 'true' }), async (app) => {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    assert.ok(res.headers['content-security-policy'].includes('upgrade-insecure-requests'));
  });
});

// ---------- F6 分支 A XFF 接线 ----------

test('F6：trustProxy 开启时限流键取 XFF 首跳而非 127.0.0.1', async () => {
  await withApp(makeEnv({
    PHOTOWALL_TRUST_PROXY: 'true',
    PHOTOWALL_RATE_PER_MIN: '1',
  }), async (app) => {
    const body = multipartBody({ fields: { text: '甲' } });
    const h1 = { 'x-forwarded-for': '203.0.113.1' };
    const h2 = { 'x-forwarded-for': '198.51.100.2' };

    const r1 = await postInject(app, body, h1);
    assert.equal(r1.statusCode, 201, 'XFF 首跳 A 首次投稿应放行');

    const r2 = await postInject(app, body, h2);
    assert.equal(r2.statusCode, 201, '不同 XFF 首跳应各自独立限流桶（未塌缩到 127.0.0.1 单桶）');

    const r3 = await postInject(app, body, h1);
    assert.equal(r3.statusCode, 429, '同一 XFF 首跳第二次投稿应被限流');
  });
});

test('F6：trustProxy 关闭（分支 B）时 XFF 被忽略，限流键仍为 socket addr', async () => {
  await withApp(makeEnv({
    PHOTOWALL_RATE_PER_MIN: '1',
  }), async (app) => {
    const body = multipartBody({ fields: { text: '乙' } });
    const r1 = await postInject(app, body, { 'x-forwarded-for': '203.0.113.9' });
    assert.equal(r1.statusCode, 201);
    const r2 = await postInject(app, body, { 'x-forwarded-for': '198.51.100.8' });
    assert.equal(r2.statusCode, 429, 'trustProxy 关闭时伪造 XFF 不生效，仍按 127.0.0.1 计桶');
  });
});
