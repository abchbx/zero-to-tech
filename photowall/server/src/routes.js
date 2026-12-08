'use strict';

/**
 * routes.js — API 路由 + 安全头 + 错误契约（plan.md §3）
 *
 * 错误契约全部 JSON：{ error: { code, message, retryAfter? } }，
 * message 为人类可读中文提示，绝不外泄堆栈。
 */

const { ValidationError, validateText, validateTitle, sanitizeOrigName } = require('./validate');
const { clientHashOf } = require('./ratelimit');
const { collectMultipart, processImage } = require('./upload');

class ApiError extends Error {
  constructor(status, code, message, retryAfter = 0) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

function jsonError(reply, status, code, message, retryAfter) {
  const body = { error: { code, message } };
  if (retryAfter) body.error.retryAfter = retryAfter;
  return reply.code(status).send(body);
}

// CSP 最严（plan.md §7）；前端零 inline，故 script-src/style-src 仅 'self'
// F7：upgrade-insecure-requests 仅在 https 直连或分支 A（公网反代，PHOTOWALL_UPGRADE_INSECURE=true）注入；
// 分支 B 纯 http 直连时若仍注入，同源子资源会被强制升级为 https 加载失败。
const CSP_BASE = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

const CSP_UPGRADE_DIRECTIVE = 'upgrade-insecure-requests';

const MAX_LIMIT = 50;
const DEFAULT_LIMIT = 20;

function registerRoutes(app, { config, store, limiter }) {
  limiter.setUploadDir(config.uploadDir);

  const upgradeInsecure =
    config.limits.upgradeInsecureRequests === true || config.limits.upgradeInsecureRequests === 'true';

  app.addHook('onRequest', async (request, reply) => {
    // F7：upgrade-insecure-requests 仅在 https 直连或分支 A 显式开启时注入
    const csp =
      request.protocol === 'https' || upgradeInsecure
        ? `${CSP_BASE}; ${CSP_UPGRADE_DIRECTIVE}`
        : CSP_BASE;
    reply.header('content-security-policy', csp);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('permissions-policy', 'interest-cohort=()');
    reply.header('cross-origin-opener-policy', 'same-origin');
    reply.header('x-frame-options', 'DENY');
  });

  // ---- 存活探针 ----
  app.get('/healthz', async () => ({ ok: true }));

  // ---- 投稿列表（时间倒序游标分页） ----
  app.get('/api/posts', async (request, reply) => {
    const q = request.query || {};
    let limit = DEFAULT_LIMIT;
    if (q.limit != null) {
      const n = Number(q.limit);
      if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
        return jsonError(reply, 400, 'bad_request', `limit 须为 1–${MAX_LIMIT} 的整数`);
      }
      limit = n;
    }
    let cursor = null;
    if (q.cursor != null) {
      const n = Number(q.cursor);
      if (!Number.isInteger(n) || n < 0 || n > Date.now()) {
        return jsonError(reply, 400, 'bad_request', 'cursor 非法（须为正整数 unix 毫秒）');
      }
      cursor = n;
    }
    const { posts, nextCursor } = store.listPosts({ limit, cursor });
    return reply.send({ posts, nextCursor });
  });

  // ---- 匿名投稿（multipart） ----
  app.post('/api/posts', async (request, reply) => {
    const now = Date.now();
    const ip = request.ip;
    const ua = request.headers['user-agent'] || '';
    const hash = clientHashOf(ip, ua);

    const { fields, file } = await collectMultipart(request, config.limits.fileMaxBytes);

    // 1) 文本/标题校验（服务端权威校验，plan.md §3 安全契约）
    const text = validateText(fields.text, config.limits.textMax);
    const title = validateTitle(fields.title, config.limits.titleMax);

    // 2) 限流 / 配额 / 容量（友好提示，绝不 500）
    const rate = limiter.checkRate(hash, now);
    if (!rate.allowed) {
      return jsonError(reply, 429, 'rate_limited', '今天投得太勤啦，明天再来或稍后再试', rate.retryAfter);
    }
    const quota = limiter.checkQuota(hash, now);
    if (!quota.allowed) {
      return jsonError(reply, 429, 'rate_limited', '今天投得太勤啦，明天再来或稍后再试', quota.retryAfter);
    }
    const capacity = limiter.checkCapacity();
    if (!capacity.allowed) {
      return jsonError(reply, 503, 'capacity_full', '投稿墙暂时装满啦，请稍后再来');
    }
    const global = limiter.checkGlobal(now);
    if (!global.allowed) {
      return jsonError(reply, 429, 'rate_limited', '今天投得太勤啦，明天再来或稍后再试', global.retryAfter);
    }

    // 3) 图片管线（可选）
    let imagePath = null;
    let thumbPath = null;
    let origName = null;
    if (file !== null) {
      const { imagePath: ip_, thumbPath: tp, origName: _n } = await processImage(file.buf, {
        uploadDir: config.uploadDir,
        thumbDir: config.thumbDir,
        pixelMax: config.limits.pixelMax,
      });
      imagePath = ip_;
      thumbPath = tp;
      origName = sanitizeOrigName(file.origName);
    }

    // 4) 落库（参数化的 Store.insertPost）
    const id = store.insertPost({
      text,
      title,
      imagePath,
      thumbPath,
      origName,
      clientHash: hash,
      createdAt: now,
    });

    request.log.info(
      { postId: id, hasImage: imagePath != null, hashPrefix: hash.slice(0, 4) },
      'post accepted',
    );
    return reply.code(201).send({
      post: {
        id,
        title,
        text,
        thumb_url: thumbPath,
        image_url: imagePath,
        created_at: now,
      },
    });
  });

  // ---- 图片直出（仅 GET；文件名随机 UUID，重编码产物） ----
  // 由 @fastify/static 注册于 /uploads（见 index.js），此处兜底 404 JSON 契约
  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/uploads/') || request.url.startsWith('/api/')) {
      return jsonError(reply, 404, 'not_found', '投稿或图片不存在');
    }
    return reply.code(404).send({ error: { code: 'not_found', message: '接口不存在' } });
  });
}

/** Fastify 全局错误处理器：契约映射 + 日志脱敏，绝不外泄堆栈 */
function makeErrorHandler(log) {
  return async function errorHandler(error, request, reply) {
    if (error instanceof ValidationError) {
      const status = error.code === 'too_large' ? 413 : error.code === 'unsupported_type' ? 415 : 400;
      return jsonError(reply, status, error.code, error.message);
    }
    if (error instanceof ApiError) {
      return jsonError(reply, error.status, error.code, error.message, error.retryAfter);
    }
    // multipart 解析期错误：413 超限 / 415 类型不支持
    const status = error.statusCode;
    if (status === 413) {
      return jsonError(reply, 413, 'too_large', '图片太大了，请压缩到 10MB 以内');
    }
    if (status === 415) {
      return jsonError(reply, 415, 'unsupported_type', '只支持 JPG/PNG/WebP/AVIF/GIF 图片');
    }
    if (status === 400) {
      return jsonError(reply, 400, 'bad_request', '请求格式不正确，请检查后重试');
    }
    // 兜底：日志记录完整错误，响应仅通用文案
    log.error({ err: error }, 'unhandled error');
    return jsonError(reply, 500, 'internal_error', '服务器开小差了，请稍后再试');
  };
}

module.exports = { registerRoutes, makeErrorHandler, ApiError, MAX_LIMIT, DEFAULT_LIMIT };
