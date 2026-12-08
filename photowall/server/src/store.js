'use strict';

/**
 * store.js — better-sqlite3 数据访问层
 *
 * 全部语句参数化（无字符串拼接 SQL）。posts 只读查询走 WAL 并发读。
 */

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

/** UTC 当天 00:00 的 unix 毫秒（日配额按 UTC 日计，plan.md §5） */
function dayStartMs(now = Date.now()) {
  const d = new Date(now);
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime();
}

function initStore({ dbPath, schemaPath, uploadDir, thumbDir }) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(uploadDir, { recursive: true });
  fs.mkdirSync(thumbDir, { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  db.exec(fs.readFileSync(schemaPath, 'utf8'));
  return db;
}

class Store {
  constructor(db) {
    this.db = db;
    this._insert = db.prepare(
      `INSERT INTO posts (text, title, image_path, thumb_path, orig_name, client_hash, created_at)
       VALUES (@text, @title, @imagePath, @thumbPath, @origName, @clientHash, @createdAt)`,
    );
    this._list = db.prepare(
      `SELECT id, title, text, image_path, thumb_path, created_at
         FROM posts
        WHERE (@cursor IS NULL OR created_at < @cursor)
        ORDER BY created_at DESC, id DESC
        LIMIT @limit`,
    );
    this._countHash = db.prepare(
      `SELECT COUNT(*) AS n FROM posts WHERE client_hash = ? AND created_at >= ?`,
    );
    this._countAll = db.prepare(
      `SELECT COUNT(*) AS n FROM posts WHERE created_at >= ?`,
    );
  }

  insertPost({ text, title, imagePath, thumbPath, origName, clientHash, createdAt }) {
    const info = this._insert.run({ text, title, imagePath, thumbPath, origName, clientHash, createdAt });
    return Number(info.lastInsertRowid);
  }

  /** 时间倒序游标分页：cursor=上一页最后一条的 created_at（ms）；多取 1 条判断还有下一页 */
  listPosts({ limit = 20, cursor = null }) {
    const rows = this._list.all({
      limit: limit + 1,
      cursor: cursor == null ? null : Number(cursor),
    });
    const hasMore = rows.length > limit;
    const posts = rows.slice(0, limit).map((r) => ({
      id: r.id,
      title: r.title,
      text: r.text,
      image_url: r.image_path,
      thumb_url: r.thumb_path,
      created_at: r.created_at,
    }));
    const nextCursor = hasMore && posts.length > 0 ? posts[posts.length - 1].created_at : null;
    return { posts, nextCursor };
  }

  countByHashSince(hash, sinceMs) {
    return this._countHash.get(hash, sinceMs).n;
  }

  countSince(sinceMs) {
    return this._countAll.get(sinceMs).n;
  }
}

module.exports = { Store, initStore, dayStartMs };
