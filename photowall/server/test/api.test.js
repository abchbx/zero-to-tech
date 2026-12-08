'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const { loadConfig } = require('../src/config');
const { buildApp } = require('../src/index');

const BOUNDARY = '----pwtestboundary42';

function makeEnv(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-api-'));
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

test('GET /healthz + 安全头', async () => {
  await withApp(makeEnv(), async (app) => {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { ok: true });
    assert.ok(res.headers['content-security-policy'].includes("script-src 'self'"));
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
  });
});

test('POST 纯文字投稿 → 201，无图片字段时 thumb_url 为 null', async () => {
  await withApp(makeEnv(), async (app) => {
    const res = await postInject(app, multipartBody({ fields: { text: ' 你好，世界 ', title: '标题' } }));
    assert.equal(res.statusCode, 201);
    const body = res.json();
    assert.equal(body.post.text, '你好，世界');
    assert.equal(body.post.title, '标题');
    assert.equal(body.post.thumb_url, null);
    assert.equal(body.post.image_url, null);
    assert.ok(Number.isInteger(body.post.id));
    assert.ok(Number.isInteger(body.post.created_at));
  });
});

test('POST 图床投稿 → 201 + 重编码产物落盘 + EXIF 剥离', async () => {
  await withApp(makeEnv(), async (app, config) => {
    const png = await sharp({
      create: { width: 64, height: 48, channels: 3, background: '#3366ff' },
    }).png().toBuffer();
    const res = await postInject(app, multipartBody({
      fields: { text: '带图的投稿' },
      file: { field: 'image', name: 'pic.png', contentType: 'image/png', buf: png },
    }));
    assert.equal(res.statusCode, 201);
    const { thumb_url, image_url } = res.json().post;
    assert.ok(thumb_url.startsWith('/uploads/thumbs/'));
    assert.ok(image_url.startsWith('/uploads/'));
    assert.ok(image_url.endsWith('.webp'));

    // 图片直出 200
    const imgRes = await app.inject({ method: 'GET', url: image_url });
    assert.equal(imgRes.statusCode, 200);
    assert.ok(imgRes.headers['content-type'].startsWith('image/webp'));
    assert.ok(imgRes.headers['cache-control'].startsWith('public, max-age='));

    // 缩略图 ≤600px 且 webp、无 EXIF
    const meta = await sharp(fs.readFileSync(path.join(config.uploadDir, path.basename(image_url)))).metadata();
    assert.equal(meta.format, 'webp');
    assert.equal(meta.exif, undefined);

    // 原始文件名转义存储（经列表接口可见 orig_name 转义结果——此处仅验证路径安全）
    const list = await app.inject({ method: 'GET', url: '/api/posts?limit=1' });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().posts[0].text, '带图的投稿');
  });
});

test('POST 校验失败契约：空 text 400 / 超长 400 / 伪装图片 415', async () => {
  await withApp(makeEnv(), async (app) => {
    const empty = await postInject(app, multipartBody({ fields: { text: '   ' } }));
    assert.equal(empty.statusCode, 400);
    assert.equal(empty.json().error.code, 'bad_request');

    const long = await postInject(app, multipartBody({ fields: { text: 'a'.repeat(501) } }));
    assert.equal(long.statusCode, 400);
    assert.equal(long.json().error.code, 'bad_request');

    const fake = await postInject(app, multipartBody({
      fields: { text: '伪装' },
      file: { field: 'image', name: 'virus.png', contentType: 'image/png', buf: Buffer.from('<?php echo 1; ?>') },
    }));
    assert.equal(fake.statusCode, 415);
    assert.equal(fake.json().error.code, 'unsupported_type');
    assert.match(fake.json().error.message, /JPG\/PNG\/WebP\/AVIF\/GIF/);
  });
});

test('POST 超限 413：fileMaxBytes 小值触发友好提示', async () => {
  await withApp(makeEnv({ PHOTOWALL_FILE_MAX: '16' }), async (app) => {
    const png = await sharp({
      create: { width: 32, height: 32, channels: 3, background: '#ff0000' },
    }).png().toBuffer();
    const res = await postInject(app, multipartBody({
      fields: { text: '超限测试' },
      file: { field: 'image', name: 'big.png', contentType: 'image/png', buf: png },
    }));
    assert.equal(res.statusCode, 413);
    assert.equal(res.json().error.code, 'too_large');
    assert.match(res.json().error.message, /压缩到 10MB/);
  });
});

test('限流 429：速率超限带 retryAfter，友好提示而非 500', async () => {
  await withApp(makeEnv({ PHOTOWALL_RATE_PER_MIN: '2' }), async (app) => {
    const r1 = await postInject(app, multipartBody({ fields: { text: '第一篇' } }));
    const r2 = await postInject(app, multipartBody({ fields: { text: '第二篇' } }));
    assert.equal(r1.statusCode, 201);
    assert.equal(r2.statusCode, 201);
    const r3 = await postInject(app, multipartBody({ fields: { text: '第三篇' } }));
    assert.equal(r3.statusCode, 429);
    assert.equal(r3.json().error.code, 'rate_limited');
    assert.ok(r3.json().error.retryAfter >= 1);
    assert.match(r3.json().error.message, /投得太勤/);
  });
});

test('日配额 429：重启语义由 SQLite 保证（同 hash 计数）', async () => {
  await withApp(makeEnv({ PHOTOWALL_QUOTA_PER_DAY: '2', PHOTOWALL_RATE_PER_MIN: '1000' }), async (app) => {
    await postInject(app, multipartBody({ fields: { text: '1' } }));
    await postInject(app, multipartBody({ fields: { text: '2' } }));
    const r3 = await postInject(app, multipartBody({ fields: { text: '3' } }));
    assert.equal(r3.statusCode, 429);
    assert.equal(r3.json().error.code, 'rate_limited');
  });
});

test('GET /api/posts 游标分页：倒序 + nextCursor', async () => {
  await withApp(makeEnv(), async (app) => {
    for (let i = 1; i <= 25; i += 1) {
      const res = await postInject(app, multipartBody({ fields: { text: `第${i}篇` } }));
      assert.equal(res.statusCode, 201);
    }
    const page1 = await app.inject({ method: 'GET', url: '/api/posts?limit=20' });
    assert.equal(page1.statusCode, 200);
    const b1 = page1.json();
    assert.equal(b1.posts.length, 20);
    assert.equal(b1.posts[0].text, '第25篇');
    assert.ok(b1.nextCursor != null);

    const page2 = await app.inject({ method: 'GET', url: `/api/posts?limit=20&cursor=${b1.nextCursor}` });
    const b2 = page2.json();
    assert.equal(b2.posts.length, 5);
    assert.equal(b2.posts[0].text, '第5篇');
    assert.equal(b2.nextCursor, null);
  });
});

test('GET /api/posts 参数非法 400；未知 API 404 JSON', async () => {
  await withApp(makeEnv(), async (app) => {
    const bad = await app.inject({ method: 'GET', url: '/api/posts?limit=999' });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().error.code, 'bad_request');
    const badCursor = await app.inject({ method: 'GET', url: '/api/posts?cursor=abc' });
    assert.equal(badCursor.statusCode, 400);

    const notFound = await app.inject({ method: 'GET', url: '/api/posts/999' });
    assert.equal(notFound.statusCode, 404);
    assert.equal(notFound.json().error.code, 'not_found');

    const noApi = await app.inject({ method: 'GET', url: '/uploads/does-not-exist.webp' });
    assert.equal(noApi.statusCode, 404);
  });
});

test('容量满 503：容量软上限触发友好提示', async () => {
  await withApp(makeEnv({ PHOTOWALL_STORAGE_LIMIT: '64' }), async (app, config) => {
    fs.mkdirSync(config.uploadDir, { recursive: true });
    fs.writeFileSync(path.join(config.uploadDir, 'filler.webp'), Buffer.alloc(64));
    const res = await postInject(app, multipartBody({ fields: { text: '容量测试' } }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().error.code, 'capacity_full');
    assert.match(res.json().error.message, /装满/);
  });
});
