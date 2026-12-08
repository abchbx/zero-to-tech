'use strict';

/**
 * config.js — 环境变量与默认值
 *
 * 部署形态（plan.md §6）：数据根目录默认 /var/lib/photowall，
 * 本机测试可用 PHOTOWALL_ROOT 覆盖（tests 即用临时目录）。
 * 所有可调参数（plan.md §5）均可用环境变量覆盖，P4 前可人工调整。
 */

const path = require('node:path');

const MB = 1024 * 1024;
const GB = 1024 * MB;

function parseIntStrict(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function loadConfig(env = process.env) {
  const root = env.PHOTOWALL_ROOT || '/var/lib/photowall';
  return {
    host: env.PHOTOWALL_HOST || '127.0.0.1',
    port: parseIntStrict(env.PHOTOWALL_PORT || '3000', 3000),
    root,
    uploadDir: path.join(root, 'uploads'),
    thumbDir: path.join(root, 'uploads', 'thumbs'),
    dbPath: path.join(root, 'db', 'photowall.db'),
    schemaPath: path.join(__dirname, '..', '..', 'db', 'schema.sql'),
    publicDir: path.join(__dirname, '..', '..', 'public'),
    limits: {
      textMax: parseIntStrict(env.PHOTOWALL_TEXT_MAX || '500', 500),
      titleMax: parseIntStrict(env.PHOTOWALL_TITLE_MAX || '100', 100),
      fileMaxBytes: parseIntStrict(env.PHOTOWALL_FILE_MAX || String(10 * MB), 10 * MB),
      ratePerMinute: parseIntStrict(env.PHOTOWALL_RATE_PER_MIN || '10', 10),
      quotaPerDay: parseIntStrict(env.PHOTOWALL_QUOTA_PER_DAY || '50', 50),
      globalPerDay: parseIntStrict(env.PHOTOWALL_GLOBAL_PER_DAY || '500', 500),
      storageSoftLimitBytes: parseIntStrict(
        env.PHOTOWALL_STORAGE_LIMIT || String(5 * GB),
        5 * GB,
      ),
      // F5：像素炸弹闸门（§4.2 步骤 4–5），默认 8000 万像素
      pixelMax: parseIntStrict(env.PHOTOWALL_PIXEL_MAX || '80000000', 80_000_000),
      // F7：upgrade-insecure-requests 注入开关（仅分支 A 公网 https 场景开启）
      upgradeInsecureRequests: env.PHOTOWALL_UPGRADE_INSECURE === 'true',
    },
    // F6：信任反代 X-Forwarded-For（仅分支 A，Caddy 单跳可信；分支 B 保持 false 用 socket addr）
    trustProxy: env.PHOTOWALL_TRUST_PROXY === 'true',
  };
}

module.exports = { loadConfig };
