'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadConfig } = require('../src/config');
const { Store, initStore } = require('../src/store');
const { RateLimiter } = require('../src/ratelimit');

function makeEnv(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rl-'));
  return loadConfig({
    PHOTOWALL_ROOT: root,
    PHOTOWALL_RATE_PER_MIN: '3',
    PHOTOWALL_QUOTA_PER_DAY: '5',
    PHOTOWALL_GLOBAL_PER_DAY: '100',
    PHOTOWALL_STORAGE_LIMIT: '1024',
    ...overrides,
  });
}

test('滑动窗口速率：超限 429 + retryAfter', () => {
  const cfg = makeEnv();
  const store = new Store(initStore({
    dbPath: cfg.dbPath,
    schemaPath: cfg.schemaPath,
    uploadDir: cfg.uploadDir,
    thumbDir: cfg.thumbDir,
  }));
  const limiter = new RateLimiter(store, cfg.limits);
  limiter.setUploadDir(cfg.uploadDir);

  const r1 = limiter.checkRate('hash-a', 1000);
  const r2 = limiter.checkRate('hash-a', 2000);
  const r3 = limiter.checkRate('hash-a', 3000);
  assert.equal(r1.allowed, true);
  assert.equal(r2.allowed, true);
  assert.equal(r3.allowed, true);
  const r4 = limiter.checkRate('hash-a', 3000);
  assert.equal(r4.allowed, false);
  assert.equal(r4.reason, 'rate');
  assert.ok(r4.retryAfter >= 1);

  // 窗口滑过后恢复
  const r5 = limiter.checkRate('hash-a', 1000 + 61_000);
  assert.equal(r5.allowed, true);
});

test('日配额：基于 posts 表计数，重启不丢语义', () => {
  const cfg = makeEnv();
  const store = new Store(initStore({
    dbPath: cfg.dbPath,
    schemaPath: cfg.schemaPath,
    uploadDir: cfg.uploadDir,
    thumbDir: cfg.thumbDir,
  }));
  const limiter = new RateLimiter(store, cfg.limits);
  const today = Date.now();
  for (let i = 0; i < 5; i += 1) {
    store.insertPost({ text: 'x', title: null, imagePath: null, thumbPath: null, origName: null, clientHash: 'hash-b', createdAt: today });
  }
  const q = limiter.checkQuota('hash-b', today);
  assert.equal(q.allowed, false);
  assert.equal(q.reason, 'quota');
  assert.ok(q.retryAfter >= 1);
  assert.equal(limiter.checkQuota('hash-c', today).allowed, true);
});

test('全局日容量', () => {
  const cfg = makeEnv({ PHOTOWALL_GLOBAL_PER_DAY: '2' });
  const store = new Store(initStore({
    dbPath: cfg.dbPath,
    schemaPath: cfg.schemaPath,
    uploadDir: cfg.uploadDir,
    thumbDir: cfg.thumbDir,
  }));
  const limiter = new RateLimiter(store, cfg.limits);
  const now = Date.now();
  store.insertPost({ text: 'x', title: null, imagePath: null, thumbPath: null, origName: null, clientHash: 'h1', createdAt: now });
  store.insertPost({ text: 'y', title: null, imagePath: null, thumbPath: null, origName: null, clientHash: 'h2', createdAt: now });
  assert.equal(limiter.checkGlobal(now).allowed, false);
});

test('容量软上限：目录字节求和', () => {
  const cfg = makeEnv({ PHOTOWALL_STORAGE_LIMIT: '100' });
  fs.mkdirSync(cfg.uploadDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.uploadDir, 'a.webp'), Buffer.alloc(60));
  fs.writeFileSync(path.join(cfg.uploadDir, 'b.webp'), Buffer.alloc(60));
  const store = new Store(initStore({
    dbPath: cfg.dbPath,
    schemaPath: cfg.schemaPath,
    uploadDir: cfg.uploadDir,
    thumbDir: cfg.thumbDir,
  }));
  const limiter = new RateLimiter(store, cfg.limits);
  limiter.setUploadDir(cfg.uploadDir);
  assert.equal(limiter.checkCapacity().allowed, false);
  assert.equal(limiter.checkCapacity().reason, 'capacity');
});
