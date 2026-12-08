'use strict';

/**
 * e2e-security.test.js — P3 端到端安全用例（真实 HTTP 服务进程 + headless Chrome）
 *
 * 覆盖验收清单：
 *  1. 上传 .exe 伪装 .png → 415 拒绝，原始字节不落盘
 *  2. 超 10MB 上传 → 413 友好提示
 *  3. 文字含 <script>alert(1)</script> → 存储为纯文本，浏览器不执行（headless Chrome dump-dom 验证）
 *  4. 单 IP 超频（默认 10 次/分）→ 429 友好提示 + retryAfter
 *  5. 单 IP 超日配额 → 429 友好提示
 *  6. 上传 → 列表可见 → 重启服务数据仍在（SQLite 持久化 + 图片文件仍在）
 *  7. /uploads 路径穿越无内容泄漏（审计项 A9 安全属性；契约差距见发现 F-AC1）
 *  8. X-Forwarded-For 伪造不绕过限流（trustProxy=false，审计项 A5/T4）
 *
 * 与单元测试的区别：本文件 spawn 真实 `node src/index.js` 进程并经 HTTP 访问，
 * 验证的是进程级行为（监听地址、落盘、重启持久化、真实浏览器渲染）。
 * 端口动态分配（PHOTOWALL_PORT=0 + 从 stdout 解析 listening 行），规避固定端口竞态。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const SERVER_DIR = path.join(__dirname, '..');
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

const BOUNDARY = '----pwe2eboundary42';

function findChrome() {
  for (const p of CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return null;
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

function walkFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { /* 不存在 */ }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else out.push(full);
    }
  }
  return out;
}

async function startServer(envOverrides, existingRoot = null) {
  const root = existingRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'pw-e2e-'));
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      PHOTOWALL_ROOT: root,
      PHOTOWALL_HOST: '127.0.0.1',
      PHOTOWALL_PORT: '0', // 动态端口，规避固定端口被临时连接占用的竞态
      ...envOverrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdoutBuf = '';
  let resolvePort;
  const portPromise = new Promise((r) => { resolvePort = r; });
  child.stdout.on('data', (d) => {
    stdoutBuf += d.toString('utf8');
    const m = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(stdoutBuf);
    if (m) resolvePort(Number(m[1]));
  });
  child.stderr.on('data', () => {});
  const port = await Promise.race([
    portPromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('server did not log listening line')), 20000)),
  ]);
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10000;
  for (;;) {
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) break;
    } catch { /* 未就绪 */ }
    if (Date.now() > deadline) throw new Error(`server on :${port} did not become healthy`);
    await new Promise((r) => setTimeout(r, 150));
  }
  return {
    base,
    root,
    port,
    async stop() {
      child.kill('SIGTERM');
      const exited = await new Promise((resolve) => {
        child.once('exit', resolve);
        setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000);
      });
      return exited;
    },
    child,
  };
}

async function post(server, body) {
  const res = await fetch(`${server.base}/api/posts`, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    body,
  });
  let json = null;
  try { json = await res.json(); } catch { /* 非 JSON */ }
  return { status: res.status, json };
}

async function getJson(server, url) {
  const res = await fetch(`${server.base}${url}`);
  return { status: res.status, json: await res.json() };
}

/** headless Chrome 渲染页面并返回序列化后的 DOM（页面 JS 已执行） */
async function dumpDom(browserPath, url) {
  const proc = spawn(browserPath, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--virtual-time-budget=8000',
    '--dump-dom',
    url,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  proc.stdout.on('data', (d) => { out += d.toString('utf8'); });
  const code = await new Promise((resolve) => {
    proc.once('exit', resolve);
    setTimeout(() => { proc.kill('SIGKILL'); resolve(-1); }, 30000);
  });
  return { dom: out, exitCode: code };
}

test('E2E-1: .exe 伪装 .png 上传被拒（415），原始字节不落盘', async () => {
  const server = await startServer({ PHOTOWALL_RATE_PER_MIN: '1000' });
  try {
    // PE/EXE 头 (MZ) + PHP 内容，扩展名与 Content-Type 均伪装为 png
    const exeBuf = Buffer.concat([
      Buffer.from('MZ\x90\x00\x03\x00\x00\x00\x04\x00', 'latin1'),
      Buffer.from('<?php echo 1; ?> evil payload ', 'utf8'),
      Buffer.alloc(512, 0x41),
    ]);
    const res = await post(server, multipartBody({
      fields: { text: '伪装测试' },
      file: { field: 'image', name: 'virus.png', contentType: 'image/png', buf: exeBuf },
    }));
    assert.equal(res.status, 415);
    assert.equal(res.json.error.code, 'unsupported_type');
    assert.match(res.json.error.message, /JPG\/PNG\/WebP\/AVIF\/GIF/);

    // 原始字节永不落盘：uploads 目录应为空（无 .exe、无 .php、无任何文件）
    const files = walkFiles(path.join(server.root, 'uploads'));
    assert.deepEqual(files, [], `uploads 目录应无落盘文件，实际: ${JSON.stringify(files)}`);
  } finally {
    await server.stop();
  }
});

test('E2E-2: 超 10MB 上传被拒（413）且给友好提示', async () => {
  const server = await startServer({ PHOTOWALL_RATE_PER_MIN: '1000' });
  try {
    const big = Buffer.alloc(11 * 1024 * 1024, 0x00);
    big.writeUInt32BE(0x89504e47, 0); // PNG 魔数开头（绕过 Content-Type 信任）
    const res = await post(server, multipartBody({
      fields: { text: '超大图测试' },
      file: { field: 'image', name: 'huge.png', contentType: 'image/png', buf: big },
    }));
    assert.equal(res.status, 413);
    assert.equal(res.json.error.code, 'too_large');
    assert.match(res.json.error.message, /压缩到 10MB/);
    const files = walkFiles(path.join(server.root, 'uploads'));
    assert.deepEqual(files, [], '超限请求不得残留任何落盘文件');
  } finally {
    await server.stop();
  }
});

test('E2E-3: 文字含 <script>alert(1)</script> 被转义不执行（headless Chrome 验证）', async () => {
  const server = await startServer({ PHOTOWALL_RATE_PER_MIN: '1000' });
  try {
    const xss = '<script>alert(1)</script>';
    const created = await post(server, multipartBody({ fields: { text: xss, title: 'xss-title' } }));
    assert.equal(created.status, 201);

    // API 层：文字原样存储（JSON 传输层负责转义，由浏览器 textContent 双保险渲染）
    const list = await getJson(server, '/api/posts?limit=10');
    assert.equal(list.status, 200);
    assert.equal(list.json.posts[0].text, xss);

    // 浏览器层：headless Chrome 渲染 public/index.html + app.js 后 dump-dom
    const chrome = findChrome();
    assert.ok(chrome, '本机需有 Chrome/Edge 才能做浏览器级 XSS 验证');
    const { dom, exitCode } = await dumpDom(chrome, `${server.base}/`);
    assert.notEqual(exitCode, -1, 'Chrome dump-dom 应在超时前完成');
    assert.ok(dom.includes('&lt;script&gt;alert(1)&lt;/script&gt;'),
      'DOM 中 script 标签应被转义为文本节点（textContent 渲染）');
    assert.ok(!dom.includes('<script>alert(1)</script>'),
      'DOM 中不得存在可执行的 script 元素');
  } finally {
    await server.stop();
  }
});

test('E2E-4: 单 IP 超频被友好拒绝（429 + retryAfter，默认 10 次/分）', async () => {
  const server = await startServer({}); // 完全默认限流参数
  try {
    const statuses = [];
    for (let i = 0; i < 12; i += 1) {
      const res = await post(server, multipartBody({ fields: { text: `刷屏${i}` } }));
      statuses.push(res.status);
    }
    assert.equal(statuses[0], 201);
    assert.equal(statuses[9], 201); // 第 10 次仍放行
    assert.equal(statuses[10], 429); // 第 11 次超频
    assert.equal(statuses[11], 429);
    const rejected = await post(server, multipartBody({ fields: { text: '再试' } }));
    assert.equal(rejected.status, 429);
    assert.equal(rejected.json.error.code, 'rate_limited');
    assert.match(rejected.json.error.message, /投得太勤/);
    assert.ok(rejected.json.error.retryAfter >= 1, '429 应携带 retryAfter');
  } finally {
    await server.stop();
  }
});

test('E2E-5: 单 IP 超日配额被友好拒绝（429）', async () => {
  const server = await startServer({
    PHOTOWALL_RATE_PER_MIN: '1000',
    PHOTOWALL_QUOTA_PER_DAY: '3',
  });
  try {
    const s = [];
    for (let i = 0; i < 4; i += 1) {
      s.push((await post(server, multipartBody({ fields: { text: `配额${i}` } }))).status);
    }
    assert.deepEqual(s, [201, 201, 201, 429]);
    const rejected = await post(server, multipartBody({ fields: { text: '超配额' } }));
    assert.equal(rejected.status, 429);
    assert.equal(rejected.json.error.code, 'rate_limited');
    assert.match(rejected.json.error.message, /投得太勤/);
    assert.ok(rejected.json.error.retryAfter >= 1);
  } finally {
    await server.stop();
  }
});

test('E2E-7: /uploads 路径穿越无内容泄漏（审计项 A9 安全属性）', async () => {
  const server = await startServer({ PHOTOWALL_RATE_PER_MIN: '1000' });
  try {
    // 在 root 放"机密"文件：穿越若能读到内容即为泄漏
    const secret = path.join(server.root, 'secret-file.txt');
    fs.writeFileSync(secret, 'TOP-SECRET-PROBE-CONTENT');
    fs.writeFileSync(path.join(server.root, 'uploads', 'ok.webp'), 'NORMAL-FILE');

    const cases = [
      '/uploads/..%2fsecret-file.txt',
      '/uploads/%2e%2e/secret-file.txt',
      '/uploads/..%5csecret-file.txt',
      '/uploads/..%2f..%2fsecret-file.txt',
      '/uploads/thumbs/..%2f..%2fsecret-file.txt',
      '/uploads/..%2f..%2f..%2fetc%2fpasswd',
    ];
    const statuses = [];
    for (const u of cases) {
      const res = await fetch(`${server.base}${u}`);
      const text = await res.text();
      statuses.push(`${res.status}`);
      assert.ok(!text.includes('TOP-SECRET-PROBE-CONTENT'),
        `${u} 不得泄漏 root 目录文件内容`);
      assert.ok(res.status !== 200, `${u} 不得以 200 返回任何内容`);
    }
    // 对照：正常文件可访问
    const ok = await fetch(`${server.base}/uploads/ok.webp`);
    assert.equal(ok.status, 200);

    // 契约差距记录（P3 发现 F-AC1）：穿越探测返回 500 internal_error 而非 404，
    // 违反错误契约（应 404 not_found），且服务端日志留异常栈；安全上无内容泄漏。
    console.log(`[finding F-AC1] traversal statuses: ${statuses.join(',')}`);
  } finally {
    await server.stop();
  }
});

test('E2E-8: X-Forwarded-For 伪造不绕过限流（trustProxy=false，审计项 A5/T4）', async () => {
  const server = await startServer({}); // 默认限流
  try {
    // 每次伪造不同 XFF，模拟攻击者轮换"IP"；后端 trustProxy=false 应只认 socket 地址
    const statuses = [];
    for (let i = 0; i < 12; i += 1) {
      const res = await fetch(`${server.base}/api/posts`, {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
          'x-forwarded-for': `10.0.0.${i}`,
        },
        body: multipartBody({ fields: { text: `xff${i}` } }),
      });
      statuses.push(res.status);
    }
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(201));
    assert.equal(statuses[10], 429, '伪造 XFF 不得绕过单 IP 限流');
    assert.equal(statuses[11], 429);
  } finally {
    await server.stop();
  }
});

test('E2E-6: 上传→列表可见→重启服务数据仍在', async () => {
  const png = await sharp({
    create: { width: 80, height: 60, channels: 3, background: '#00aa55' },
  }).png().toBuffer();

  const sharedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-e2e-persist-'));

  // 第一次启动：上传 2 篇（1 带图 1 纯文字）
  const server = await startServer({ PHOTOWALL_RATE_PER_MIN: '1000' }, sharedRoot);
  let imageUrl = null;
  try {
    const withImg = await post(server, multipartBody({
      fields: { text: '带图的投稿' },
      file: { field: 'image', name: 'pic.png', contentType: 'image/png', buf: png },
    }));
    assert.equal(withImg.status, 201);
    imageUrl = withImg.json.post.image_url;
    assert.ok(imageUrl && imageUrl.startsWith('/uploads/') && imageUrl.endsWith('.webp'));

    const plain = await post(server, multipartBody({ fields: { text: '纯文字投稿' } }));
    assert.equal(plain.status, 201);

    // 上传→列表可见
    const list1 = await getJson(server, '/api/posts?limit=10');
    assert.equal(list1.status, 200);
    assert.equal(list1.json.posts.length, 2);
    assert.equal(list1.json.posts[0].text, '纯文字投稿'); // 时间倒序
    assert.equal(list1.json.posts[1].text, '带图的投稿');
    assert.equal(list1.json.posts[1].image_url, imageUrl);
    const imgRes = await fetch(`${server.base}${imageUrl}`);
    assert.equal(imgRes.status, 200);
    assert.ok(imgRes.headers.get('content-type').startsWith('image/webp'));
    const imgBuf = Buffer.from(await imgRes.arrayBuffer());
    assert.ok(imgBuf.length > 0, '图片应有实际字节');
  } finally {
    await server.stop();
  }

  // 重启服务（同一 PHOTOWALL_ROOT）→ 数据仍在
  const server2 = await startServer({ PHOTOWALL_RATE_PER_MIN: '1000' }, sharedRoot);
  try {
    const list2 = await getJson(server2, '/api/posts?limit=10');
    assert.equal(list2.status, 200);
    assert.equal(list2.json.posts.length, 2, '重启后投稿数应保持不变');
    assert.equal(list2.json.posts[1].text, '带图的投稿');
    assert.equal(list2.json.posts[1].image_url, imageUrl, '重启后图片路径应保持不变');
    const imgRes = await fetch(`${server2.base}${imageUrl}`);
    assert.equal(imgRes.status, 200, '重启后图片仍可直出');
    const files = walkFiles(path.join(server2.root, 'uploads'));
    assert.ok(files.length >= 2, `uploads 目录应有重编码产物: ${JSON.stringify(files)}`);
  } finally {
    await server2.stop();
  }
});
