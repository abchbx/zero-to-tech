-- photowall SQLite schema（plan.md §4）
-- WAL 模式：支撑并发读；数据文件可整体备份（deploy/backup.sh）
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS posts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  text        TEXT    NOT NULL,          -- 投稿正文，≤500 字，服务端校验
  title       TEXT,                       -- 标题选填，≤100 字
  image_path  TEXT,                       -- /uploads/<uuid>.webp 或 NULL
  thumb_path  TEXT,                       -- /uploads/thumbs/<uuid>.webp 或 NULL
  orig_name   TEXT,                       -- 原始文件名（转义后，仅展示用）
  client_hash TEXT,                       -- 限流键 = sha256(ip|ua)[:16]，不存原文
  created_at  INTEGER NOT NULL            -- unix 毫秒，索引倒序
);

CREATE INDEX IF NOT EXISTS idx_posts_created ON posts (created_at DESC);
-- 日配额/全局日容量按 client_hash + 时间窗计数，此索引加速
CREATE INDEX IF NOT EXISTS idx_posts_hash_created ON posts (client_hash, created_at DESC);

CREATE TABLE IF NOT EXISTS rate_state (
  bucket_key   TEXT PRIMARY KEY,          -- 'rl:<client_hash>'（滑动窗口状态）
  count        INTEGER NOT NULL,          -- 窗口内请求数（滑动窗口实时计算）
  window_start INTEGER NOT NULL,         -- 当前窗口起始 unix 毫秒
  payload      TEXT                        -- 滑动窗口时间戳数组 JSON（重启不丢）
);
