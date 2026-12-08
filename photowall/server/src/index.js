'use strict';

/**
 * index.js — Fastify 启动 + 插件注册（plan.md §2 目录结构）
 *
 * 监听 127.0.0.1:3000（仅本机；公网暴露由 Caddy 反代，属分支 A 人工闸门动作）。
 * 日志脱敏：cookie/authorization 头 redact；req.ip 打码（决策 D5）。
 */

const fs = require('node:fs');
const Fastify = require('fastify');
const multipart = require('@fastify/multipart');
const fastifyStatic = require('@fastify/static');
const { loadConfig } = require('./config');
const { Store, initStore } = require('./store');
const { RateLimiter } = require('./ratelimit');
const { registerRoutes, makeErrorHandler } = require('./routes');

/** IP 打码：仅保留前两段（日志脱敏，不落原文） */
function maskIp(ip) {
  if (typeof ip !== 'string') return '?';
  const parts = ip.split(':');
  const head = parts.slice(0, 2).join(':');
  return parts.length > 2 ? `${head}:****` : head;
}

function makeLoggerOptions() {
  return {
    level: process.env.PHOTOWALL_LOG_LEVEL || 'info',
    redact: {
      paths: [
        'req.headers.cookie',
        'req.headers.authorization',
        'req.headers["x-api-key"]',
        'res.headers["set-cookie"]',
      ],
      censor: '[REDACTED]',
    },
    serializers: {
      req(request) {
        return {
          method: request.method,
          url: request.url,
          ip: maskIp(request.ip),
          'user-agent': typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'].slice(0, 64) : undefined,
        };
      },
      reply(reply) {
        return { statusCode: reply.statusCode };
      },
    },
  };
}

async function buildApp({ config: cfgOverride } = {}) {
  const config = cfgOverride || loadConfig();
  const store = new Store(initStore({
    dbPath: config.dbPath,
    schemaPath: config.schemaPath,
    uploadDir: config.uploadDir,
    thumbDir: config.thumbDir,
  }));
  const limiter = new RateLimiter(store, config.limits);

  const app = Fastify({
    logger: makeLoggerOptions(),
    bodyLimit: 1024 * 1024, // 非 multipart JSON body 上限 1MB
    // F6：trustProxy 仅分支 A（Caddy 单跳可信）开启；分支 B 保持 false，用 socket addr 作限流键
    trustProxy: config.trustProxy,
  });

  app.setErrorHandler(makeErrorHandler(app.log));

  // multipart：files=1、fileSize=10MB（解析期即拒，超限抛 413）
  await app.register(multipart, {
    limits: {
      fileSize: config.limits.fileMaxBytes,
      files: 1,
      fields: 16,
      fieldSize: 64 * 1024,
      parts: 20,
    },
  });

  // 图片直出：/uploads（重编码产物，随机 UUID 名；仅 GET/HEAD）
  // nosniff 由全局 onRequest 安全头统一注入；Cache-Control 由插件 cacheControl 默认值管理
  await app.register(fastifyStatic, {
    root: config.uploadDir,
    prefix: '/uploads/',
    decorateReply: false,
    index: false,
    allowDotFiles: false,
    cacheControl: true,
    maxAge: '86400',
  });

  // 前端静态（R2 交付 public/；目录缺失时跳过，部署期由 Caddy 或本服务承载）
  if (fs.existsSync(config.publicDir)) {
    await app.register(fastifyStatic, {
      root: config.publicDir,
      prefix: '/',
      index: ['index.html'],
      decorateReply: false,
      allowDotFiles: false,
    });
  }

  registerRoutes(app, { config, store, limiter });

  return { app, config, store, limiter };
}

async function start() {
  const { app, config } = await buildApp();
  await app.listen({ host: config.host, port: config.port });
  app.log.info(`photowall listening on http://${config.host}:${config.port}`);
}

if (require.main === module) {
  start().catch((err) => {
    console.error('启动失败：', err.message);
    process.exit(1);
  });
}

module.exports = { buildApp, start, loadConfig };
