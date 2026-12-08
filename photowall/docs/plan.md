# plan.md — 公开图文投稿墙（photowall）P1 设计

作者：r1-architect · 日期：2026-12-08 · 依据：t1 P0 预检（photowall/docs/p0-precheck.md）
状态：**分支判定暂定 B（仅内网）· EIP 候选 113.47.10.241（host key 异常待核）· 公网暴露推迟至 P4 再定 · 接入=目标机自行拉取 · ssh 密码交互输入**

---

## 1. 技术栈确认

| 层 | 选型 | 理由 |
|---|---|---|
| 运行时 | **Node 22 LTS**（对默认 Node 20 LTS 的书面替换理由见下） | ⚠️ 书面替换理由：任务书默认 Node 20 LTS，但 Node 20 的维护期于 2026-04 结束（以本团队运行日 2026-12 为准），继续使用将失去安全补丁。Node 22 LTS（2024-10 起）维护至 2027-10，是当前唯一仍在维护且生态（better-sqlite3/sharp 预编译二进制）完备的 LTS。**若目标机预检显示只能上 Node 20（极端约束），降级方案：Node 20.11.x + 每月手动跟进安全公告，并在部署文档标注风险。** |
| Web 框架 | Fastify 5 | 低开销、原生 JSON schema 校验（请求体/查询参数）、@fastify/multipart 成熟、错误契约干净 |
| 数据库 | better-sqlite3 + SQLite（WAL） | 单服务器低写多读场景：嵌入式无独立进程、零运维、事务可靠；WAL 支撑并发读；数据文件可整体备份 |
| 图片处理 | sharp（libvips） | 重编码、缩略图、剥 EXIF 一步完成；原生二进制免编译 |
| 前端 | 原生 HTML/CSS/JS（无框架、无构建） | 与 MWG 协议天然契合（指南即原生平台最佳实践）；攻击面最小；离线可跑 |
| 反代 | Caddy 2 | 自动 HTTPS（分支 A）、单文件配置、80/443→127.0.0.1:3000 反代一行 |
| 守护 | systemd unit | Restart=always、WantedBy=multi-user.target开机自启；日志走 journald（journaldctl 轮转） |

替换约束：除上表 Node 版本（已书面说明）外，其余全部沿用任务书默认栈，任何再替换须在决策日志书面说明理由。

## 2. 目录结构（仓库根 photowall/）

```
photowall/
├── public/                  # 前端（R2）：无构建
│   ├── index.html
│   ├── styles.css
│   └── app.js
├── server/
│   ├── src/
│   │   ├── index.js         # Fastify 启动 + 插件注册
│   │   ├── routes.js        # API 路由（/api/posts、/healthz、静态 /uploads）
│   │   ├── upload.js        # multipart 上传管线
│   │   ├── validate.js      # 文本/标题校验 + 文件 magic number 校验
│   │   ├── store.js         # better-sqlite3 数据访问层
│   │   ├── ratelimit.js     # 限流/配额（内存窗口 + SQLite 日配额）
│   │   └── config.js        # 环境变量与默认值
│   ├── test/                # node:test 单元/接口测试
│   └── package.json
├── db/schema.sql            # SQLite schema（§4）
├── deploy/
│   ├── deploy.sh            # 幂等、可重复、失败自动回滚（先备份再变更）；双模式：git pull / 对象存储拉取（目标机自行拉取，D7）
│   ├── photowall.service    # systemd unit
│   ├── Caddyfile            # 分支 A/B 双 profile
│   └── backup.sh            # 每日备份（db + uploads tar）
├── docs/
│   ├── plan.md              # 本文件
│   ├── p0-precheck.md       # P0 证据
│   ├── security-review.md   # R4 交付（威胁建模/CSP/文件校验规范）
│   └── mwg-disclosure.md    # R2 交付（MWG 披露表，编码期产出）
├── AGENTS.md                # Baseline 2024 + MWG 协议（P0 已落盘）
├── .mwgrc                   # allowOriginTrials/allowVolatileFeatures/telemetry=false
└── .agents/skills/modern-web-guidance/   # MWG skill（P0 已装配）
```

## 3. API 契约

| 方法 & 路径 | 说明 | 成功 | 失败 |
|---|---|---|---|
| `GET /healthz` | 存活探针 | 200 `{ "ok": true }` | — |
| `GET /api/posts?limit=20&cursor=<ms>` | 时间倒序分页 | 200 `{ posts: [...], nextCursor }` | 400（参数非法） |
| `POST /api/posts` | multipart/form-data：`text`（必填 ≤500 字）、`title`（选填 ≤100 字）、`image`（选填文件） | 201 `{ post: {id,title,text,thumb_url,created_at} }` | 见错误契约 |
| `GET /uploads/{name}` | 图片直出（仅 GET；文件名随机 UUID，重编码产物） | 200 image/* | 404 |

**错误契约（全部 JSON，message 为人类可读中文提示，绝不外泄堆栈）：**
- 400 `bad_request`：text 为空/超 500 字、title 超长、multipart 字段缺失
- 413 `too_large`：单文件 >10MB →「图片太大了，请压缩到 10MB 以内」
- 415 `unsupported_type`：magic number 不在白名单 →「只支持 JPG/PNG/WebP/AVIF/GIF 图片」
- 429 `rate_limited`：超频/超日配额 →「今天投得太勤啦，明天再来或稍后再试」，带 `retryAfter` 秒数
- 503 `capacity_full`：全局容量满 →「投稿墙暂时装满啦，请稍后再来」
- 500：兜底（日志脱敏后仅回通用文案）

**安全契约**：text/title 落库前服务端 trim+长度校验；输出时 HTML 转义（前端 textContent 渲染，双保险）；SQL 全参数化；文件名仅服务端随机 UUID，原始文件名仅转义后存库供展示。

## 4. schema 草案（db/schema.sql）

```sql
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
CREATE TABLE IF NOT EXISTS rate_state (
  bucket_key  TEXT PRIMARY KEY,           -- 'rl:<client_hash>' 或 'quota:<yyyymmdd>:<hash>'
  count       INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);
```

## 5. 限流 / 配额 / 容量参数（草案，P4 前可人工调）

| 参数 | 默认值 | 说明 |
|---|---|---|
| 单 IP 速率 | 10 次/分钟（滑动窗口） | 超限 429 + retryAfter |
| 单 IP 日配额 | 50 次/天（UTC 日） | rate_state 落 SQLite，重启不丢 |
| 全局日容量 | 500 篇/天 | 防垃圾场式灌水 |
| 总存储软上限 | 5GB | 超限 503 友好提示 + 告警（人工清理） |
| 单文件上限 | 10MB（multipart 限制先于解析） | 413 |
| 文字上限 | 500 字（UTF-16 码元计数） | 400 |
| 标题上限 | 100 字 | 400 |

限流键：`sha256(客户端IP + UA)` 前 16 位（Caddy 反代后取 X-Forwarded-For 首跳），**不存原始 IP/UA 明文**（隐私 + 日志脱敏双合规）。

## 6. 存储布局（目标机）

```
/var/lib/photowall/
├── uploads/            # 重编码原图（webp/jpeg，随机 UUID 名）
│   └── thumbs/         # 缩略图 ≤600px webp
└── db/
    ├── photowall.db    # SQLite 主库
    └── photowall.db-wal/-shm
/etc/photowall/Caddyfile        # 反代配置（600 root:root）
/etc/systemd/system/photowall.service
/var/log/photowall/             # 访问日志（脱敏）；journald 为主
```

图片管线：上传 → magic number 校验（不信任扩展名/Content-Type）→ sharp 重编码（webp q82）+ 缩略图（≤600px）+ 剥 EXIF/GPS → 随机文件名落盘 → 路径入库。**永不落盘原始字节**。

## 7. CSP 草案（R4 精化，前端零 inline）

```
default-src 'self';
script-src 'self';
style-src 'self';
img-src 'self';
connect-src 'self';
object-src 'none';
base-uri 'none';
frame-ancestors 'none';
form-action 'self';
upgrade-insecure-requests
```
配套头：`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Permissions-Policy: interest-cohort=()`、`Cross-Origin-Opener-Policy: same-origin`。前端全部外链文件（无 inline script/style）→ CSP 可开到最严。配合服务端输出转义，双层防注入。

## 8. 公网暴露方案与影响面（**仅方案，人工确认闸门，未执行**）

**分支 A（公网入口，需人工确认后才执行）：**
1. DNS：A 记录指向目标机 EIP（需域名 + ICP 备案，面向大陆公网时）
2. Caddy 监听 80/443，reverse_proxy 127.0.0.1:3000；Let's Encrypt 自动证书（仅分支 A 且有域名时申请）
3. 云安全组/防火墙仅放行 80/443（22 限来源 IP）；应用仍只听 127.0.0.1:3000，不直接对公网
4. 运维面：安全组变更、证书签发、ICP 备案均为人工闸门动作
5. ✅ **共存结论（D14 已定稿，用户 12-08）：Caddy 接管 :80**——停掉现有 nginx/1.24.0（占位页），Caddy 直接反代 127.0.0.1:3000；停 nginx 前先在目标侧备份其站点配置（运维可回滚）

**分支 B（仅内网，当前暂定）：**
- Caddy 可选（内网直连 3000 或仅内网监听），无证书；final-report 首行必须写「当前仅内网可达，未满足『谁都可以用』」+ 公网暴露待办清单。

**影响面清单（分支 A 才触发）：** DNS 解析面、云安全组面、证书面、ICP/合规面、滥用面（匿名投稿墙天然是垃圾内容靶场 → 缓解：§5 限流配额 + 容量软上限 + 可选人工审核队列 + robots.txt + 滥用投诉响应流程）、数据面（投稿含图片=用户数据，需隐私说明与删除通道）。

## 9. 分支 A/B 判定结论

**暂定：分支 B（仅内网）。**
依据（t1 P0）：172.31.12.10 从控制面全端口不可达、tracert 无入 172.16/12 路由、EIP/域名/安全组/反代现状未知。**更新（12-08）**：用户提供公网 IP 113.47.10.241，控制面直探 TCP 22/80 开放（443 关闭）、:80 为 nginx/1.24.0 (Ubuntu) 占位页——EIP 候选成立，但 **known_hosts 存有该主机三把 host key 且 ssh 报「REMOTE HOST IDENTIFICATION HAS CHANGED」→ 密码登录前必须带外核对指纹（MITM 红线，未核前禁止 ssh）**。**最终判定条件（不变）**：目标侧预检完成 + 部署期入口信息（EIP/安全组/反代/域名）+ 人工确认公网方案（§10#3 已按用户决策推迟至 P4）。两条分支的部署物都准备（deploy.sh `--branch=a|b`），避免返工；**在人工确认前禁止任何暴露动作**（AGENTS.md 硬约束）。

## 10. 待人工确认项清单（P1 闸门）

| # | 事项 | 状态 |
|---|---|---|
| 1 | 目标接入路径 | ✅ **已定（用户 12-08）：目标机自行拉取**（deploy.sh 双模式 git pull / 对象存储拉取；不再走 CloudShell 推送） |
| 2 | 目标侧预检（OS/Node/docker/磁盘/EIP/域名/安全组/反代） | ⏳ 待办（依赖接入落地；EIP 候选 113.47.10.241 已有直探证据，host key 待核） |
| 3 | 公网暴露决策（分支 A）与 ICP 备案 | ⏸ **推迟至 P4（用户 12-08：部署时再定）**；P1 保持 A/B 双轨 |
| 4 | ssh 认证方式 | ✅ **已定（用户 12-08）：密码交互输入**（不配密钥；仅 ssh 提示时输入、600 临时文件、用完即删） |
| 5 | Node 22 LTS（本计划书面替换 Node 20）确认或否决 | ✅ **已定（用户 12-08）：确认 Node 22 LTS**（D11） |
| 6 | 限流/配额参数（§5 默认值）确认或调整 | ✅ **已定（用户 12-08）：按 §5 默认**（10次/分/IP · 50篇/天/IP · 500篇/天全局 · 5GB 软上限）（D12） |
| 7 | 内容审核策略（自动全放 vs 人工队列） | ✅ **已定（用户 12-08）：仅技术防护**——服务端转义 + 严格 CSP，图片仅格式/EXIF 校验，不做内容审查（D13） |

## 11. 决策日志

| # | 决策 | 理由 | 状态 |
|---|---|---|---|
| D1 | Node 22 LTS 替换 Node 20 LTS | Node 20 维护期 2026-04 已过（运行日 2026-12），安全补丁断供；22 LTS 维护至 2027-10 | 已定（用户确认，D11） |
| D2 | 分支暂定 B | P0 证据：控制面不可达、EIP 未知；「内网可达≠上线」纪律 | 待目标侧预检 |
| D3 | 部署通道改用 scp+tar 替代 rsync | 控制面无 rsync（Windows）；tar 打包等价可重复 | 已定 |
| D4 | 前端零 inline script/style | CSP 最严 + MWG 原生平台实践 | 已定 |
| D5 | 限流键存哈希不存原文 IP/UA | 隐私合规 + 日志脱敏 | 已定 |
| D6 | 图片管线「重编码后才落盘」 | 杜绝原始恶意字节落盘；EXIF/GPS 剥离 | 已定 |
| D7 | 接入路径=目标机自行拉取 | CloudShell 无直连路由（t1）；deploy.sh 双模式：git pull / 对象存储拉取 | 已定（用户 12-08） |
| D8 | ssh 密码交互输入、不配密钥 | 凭据纪律：仅 ssh 提示时输入、600 临时文件、用完即删；密码不入任何文件/日志。**用户 12-08 明确选择「不改」目标机密码，暴露风险自担，不再催改** | 已定（用户 12-08） |
| D9 | 公网暴露推迟至 P4 再定 | P1 保持 A/B 双轨；拿到入口信息（EIP/安全组/反代/域名）后最终判定 | 已定（用户 12-08） |
| D10 | EIP 候选 113.47.10.241 + host key 异常待核 | 控制面直探 22/80 开、:80 nginx 占位页；known_hosts 三把 host key 且 ssh 报 identification changed → **用户 12-08 选择「提供指纹」**：等用户给 ed25519 指纹带外核对，通过前 ssh 保持禁止 | 人工闸门（等用户指纹） |
| D11 | Node 22 LTS 栈替换确认 | 用户 12-08 拍板确认 §1 书面替换理由 | 已定（用户 12-08） |
| D12 | 限流/配额按 §5 默认 | 10次/分/IP · 50篇/天/IP · 500篇/天全局 · 5GB 软上限；用户确认默认值 | 已定（用户 12-08） |
| D13 | 审核策略=仅技术防护 | 服务端输出转义 + 严格 CSP + 图片仅格式/EXIF 校验；不做内容审查（无人工队列） | 已定（用户 12-08） |
| D14 | 分支 A 与现有 nginx :80 共存/接管策略 | **用户 12-08 定稿：Caddy 接管 :80（停 nginx，直接反代 127.0.0.1:3000）**；停 nginx 前备份站点配置可回滚 | 已定（用户 12-08） |

## 12. 阶段衔接

- P2：R4 威胁建模（t3）与 R2/R3 编码（t4/t5）并行；R2 编码前强制走 MWG search→retrieve→披露表（AGENTS.md 已装配）。技术栈/限流/审核三项已确认（D11–D13），编码依赖锁定。
- P3：R6 本机测试（t6）依赖 t4/t5。
- P4：R5 部署（t7）依赖 t6 + 接入落地（目标机自拉，D7）；分支 A/B 最终判定在 P4 拿到入口信息后（§10#3 已按 D9 推迟）；分支 B 时仍完成本机部署与验收，final-report 显式标注公网未达成。
- P5/P6：R6 验收（t9）、R1 收敛（t10）。
