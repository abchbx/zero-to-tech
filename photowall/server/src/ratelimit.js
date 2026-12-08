'use strict';

/**
 * ratelimit.js — 限流 / 配额 / 容量（plan.md §5）
 *
 * - 单 IP 速率：滑动窗口（默认 10 次/分钟），窗口时间戳数组存 SQLite，重启不丢
 * - 单 IP 日配额：posts 表按 client_hash 计数（默认 50/天，UTC 日）
 * - 全局日容量：posts 全表按天计数（默认 500/天）
 * - 总存储软上限：uploads 目录字节求和（默认 5GB）→ 503 capacity_full
 *
 * 限流键 = sha256(ip|ua)[:16]，不存原始 IP/UA 明文（决策 D5：隐私 + 日志脱敏）。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { dayStartMs } = require('./store');

function clientHashOf(ip, ua) {
  return crypto
    .createHash('sha256')
    .update(`${ip}|${ua}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

const RATE_WINDOW_MS = 60 * 1000;

class RateLimiter {
  constructor(store, limits) {
    this.store = store;
    this.ratePerMinute = limits.ratePerMinute;
    this.quotaPerDay = limits.quotaPerDay;
    this.globalPerDay = limits.globalPerDay;
    this.storageSoftLimitBytes = limits.storageSoftLimitBytes;
    this._rlGet = store.db.prepare('SELECT payload FROM rate_state WHERE bucket_key = ?');
    this._rlPut = store.db.prepare(
      `INSERT INTO rate_state (bucket_key, count, window_start, payload) VALUES (?, ?, ?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET count = excluded.count, window_start = excluded.window_start, payload = excluded.payload`,
    );
  }

  /**
   * 滑动窗口速率检查。返回 { allowed, reason, retryAfter }。
   * 每次放行都记录时间戳；超限返回 retryAfter 秒数。
   */
  checkRate(hash, now = Date.now()) {
    const key = `rl:${hash}`;
    const row = this._rlGet.get(key);
    let stamps = row ? safeParseStamps(row.payload) : [];
    const cutoff = now - RATE_WINDOW_MS;
    stamps = stamps.filter((t) => t > cutoff);

    if (stamps.length >= this.ratePerMinute) {
      const oldest = stamps[0];
      const retryAfter = Math.max(1, Math.ceil((oldest + RATE_WINDOW_MS - now) / 1000));
      return { allowed: false, reason: 'rate', retryAfter };
    }
    stamps.push(now);
    this._rlPut.run(key, stamps.length, stamps[0], JSON.stringify(stamps));
    return { allowed: true, reason: null, retryAfter: 0 };
  }

  /** 单 IP 日配额（基于 posts 表，重启不丢） */
  checkQuota(hash, now = Date.now()) {
    const count = this.store.countByHashSince(hash, dayStartMs(now));
    if (count >= this.quotaPerDay) {
      return { allowed: false, reason: 'quota', retryAfter: secondsUntilDayStart(now) };
    }
    return { allowed: true, reason: null, retryAfter: 0 };
  }

  /** 全局日容量 */
  checkGlobal(now = Date.now()) {
    const count = this.store.countSince(dayStartMs(now));
    if (count >= this.globalPerDay) {
      return { allowed: false, reason: 'global', retryAfter: secondsUntilDayStart(now) };
    }
    return { allowed: true, reason: null, retryAfter: 0 };
  }

  /** 总存储软上限（uploads 目录递归求和；超限 503 capacity_full） */
  checkCapacity() {
    let total = 0;
    try {
      total = sumDirBytes(this.uploadDirHard());
    } catch {
      return { allowed: true, reason: null }; // 统计失败不阻塞（容量软上限语义）
    }
    if (total >= this.storageSoftLimitBytes) {
      return { allowed: false, reason: 'capacity', retryAfter: 0 };
    }
    return { allowed: true, reason: null };
  }

  uploadDirHard() {
    // 由 routes 注入 uploadDir（避免循环依赖）
    return this._uploadDir || '/var/lib/photowall/uploads';
  }

  setUploadDir(dir) {
    this._uploadDir = dir;
  }
}

function safeParseStamps(s) {
  try {
    const arr = JSON.parse(s);
    return Array.isArray(arr) ? arr.filter((t) => Number.isFinite(t)) : [];
  } catch {
    return [];
  }
}

function secondsUntilDayStart(now) {
  const next = dayStartMs(now) + 24 * 60 * 60 * 1000;
  return Math.max(1, Math.ceil((next - now) / 1000));
}

function sumDirBytes(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) total += fs.statSync(full).size;
    }
  }
  return total;
}

module.exports = { RateLimiter, clientHashOf, secondsUntilDayStart };
