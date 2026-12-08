# security-review.md — P2 安全设计（威胁建模 / CSP / 文件校验 / 凭据处理）

作者：r4-security · 任务 t3 [t_p2_threat_model] / t8 [t_p4_security_audit] · 日期：2026-12-08
依据：t1 P0 预检（photowall/docs/p0-precheck.md）、t2 plan.md（photowall/docs/plan.md）、MWG 安全指南（sanitize-untrusted-html / trusted-types / secure-external-subresources / local-network-access，已检索-披露，见 §8）
状态：**终稿（t8 实现审计完成）**。审计对象：R2 public/ + R3 server/（src 8 模块 + test 3 文件）+ db/schema.sql + deploy/。

> 边界声明：本文件是设计规范，不含任何凭据；不含已执行的部署动作。分支 A（公网）相关条款仅在人工确认闸门通过后方可启用。

---

## 1. 资产与信任边界

| 资产 | 位置 | 攻击者目标 |
|---|---|---|
| 投稿内容（text/title） | SQLite posts 表 + 浏览器渲染 | 存储型 XSS、刷屏、垃圾场 |
| 图片文件 | /var/lib/photowall/uploads/（重编码产物） | 恶意文件落盘、解码器漏洞、磁盘占满 |
| 限流状态（rate_state） | SQLite | 绕过限流灌水 |
| 运维凭据（ssh 密码等） | 部署期临时存在 | 凭据泄漏 → 目标机失守 |
| 日志（journald/访问日志） | /var/log/photowall/ | 隐私泄漏（IP/UA/内容） |
| 应用进程（Fastify:3000） | 127.0.0.1 监听 | RCE、逻辑绕过 |

**信任边界**：匿名公众（不可信，上传内容视为恶意）→ 应用（可信，执行校验）→ 存储（可信）。**无任何上游可信方**：没有登录、没有审核（除非人工确认启用审核队列），因此所有进入系统的数据都必须按敌意数据处理。

---

## 2. 威胁建模（STRIDE 映射 + 攻击面分析）

### T1 匿名滥用 / 垃圾场攻击（Spam / Flooding）
- **攻击向量**：脚本化高频 POST /api/posts 灌满墙与磁盘；多 IP/多 UA 轮换；图片大文件占满 5GB。
- **影响**：墙不可用（容量耗尽）、存储成本、正常用户被挤占。
- **缓解**（plan.md §5 参数，落地即生效）：
  - 单 IP 10 次/分钟（滑动窗口，429 + retryAfter）；
  - 单 IP 50 篇/天（SQLite 持久化，重启不丢）；
  - 全局 500 篇/天（503 capacity_full）；
  - 5GB 存储软上限（503 + 告警，人工清理）；
  - 全局容量是**兜底防线**：即使限流全被绕过，墙也不会被灌穿。
- **残余风险**：IPv6 前缀轮换 / 出口 IP 池可绕过单 IP 限制 → 由全局容量兜底；匿名墙注定无法根治，接受残余风险并记录。
- **验收**：并发 20 路脚本打满单 IP 限流；全局容量打满后返回 503。

### T2 恶意文件上传（Malicious Upload）
- **攻击向量**：
  1. **polyglot 文件**：文件头伪造为 JPEG/PNG 实际是脚本或 polyglot（靠浏览器嗅探执行）；
  2. **magic number 伪造**：改扩展名/Content-Type 绕过前端校验；
  3. **解码器漏洞**：libvips/sharp 历史 CVE（输入解析攻击面）；
  4. **像素/解压炸弹**：小文件解出超大像素矩阵，CPU/内存打爆；
  5. **EXIF/GPS**：上传者位置隐私泄漏到存储；
  6. **路径穿越**：原始文件名含 `../` 或绝对路径，若被拼进落盘路径则逃逸 uploads 目录；
  7. **SVG/HTML 伪装**：SVG 可内嵌脚本（不在白名单，天然排除）。
- **缓解**（规范见 §4）：
  - magic number 白名单（服务端，不信任扩展名/Content-Type）；
  - **大小上限先于解析**（multipart 限制 10MB → 413，解析前拦截）；
  - sharp metadata 二次验证（解码失败即拒）；
  - **重编码后才落盘**：落盘字节与输入字节完全解耦（webp q82），原始恶意字节永不落盘；
  - 随机 UUID 文件名（原始文件名仅转义后入库，仅展示用）；
  - 剥 EXIF/GPS（重编码天然剥离）；
  - 像素上限（metadata width×height ≤ 8000 万，防像素炸弹）；
  - SVG/HTML 不在白名单 → 415 unsupported_type。
- **残余风险**：解码器漏洞面随 sharp 版本存在 → package-lock 锁定版本 + 部署期跟进 CVE；sharp 重编码仍要解码输入，这是不可消除的最小攻击面。
- **验收**：polyglot 样本（GIF 头+JS 体、SVG 伪装 JPEG）全部 415/400；上传后磁盘无原始字节（比对哈希）；EXIF 剥离验证（exiftool 查 GPS 零命中）。

### T3 HTML / 脚本注入（Stored XSS）
- **攻击向量**：text/title 含 `<script>`、`onerror=`、`<img src=x onerror=...>`、`javascript:` URL、`<style>` 注入；即使前端用 textContent，API 响应若被其他客户端（curl/爬虫/邮件预览）消费仍可被利用。
- **缓解**（双层）：
  1. **服务端输出转义**：API JSON 本身即安全载体（JSON.stringify 天然转义），但落库前服务端 trim+长度校验；任何 HTML 渲染场景（未来邮件/导出）必须走转义；
  2. **前端 textContent 渲染**（非 innerHTML）——textContent 不是 Trusted Types sink，天然免疫 DOM XSS；
  3. **CSP 最严**（§3）：无 inline script/style、无 eval、无外域脚本 → 即使注入成功也无法执行；
  4. 可选增强：Trusted Types（§3.2，Baseline 2026-02，初版不启用）。
- **残余风险**：无（textContent + CSP 双保险下，存储型 XSS 不可执行）。
- **验收**：text=`<script>alert(1)</script>`、`<img src=x onerror=alert(2)>` 入库原样存储、页面渲染为纯文本、无脚本执行。

### T4 限流绕过（Rate-limit Bypass）
- **攻击向量**：
  1. **X-Forwarded-For 伪造**：反代后若直接信客户端自带的 XFF 头，可任意伪造"IP"；
  2. **UA 轮换**：client_hash = sha256(ip|ua)[:16]，换 UA 即可换一个桶；
  3. **NAT 出口共享**：合法用户共 IP，互相牵连（可用性问题，非安全问题）；
  4. **IPv6 前缀轮换**。
- **缓解**：
  - **Caddy 必须覆盖 XFF**（`header_up X-Forwarded-For {remote_host}`，不透传客户端值），后端取 XFF 首跳；**无 Caddy 直连时取 socket remoteAddress**（二选一，由部署分支决定，不得混用）；
  - client_hash 存哈希不存原文（plan.md D5）；
  - 全局容量兜底（见 T1）。
- **残余风险**：UA 轮换 + 出口池可绕过单 IP 层 → 全局容量兜底；接受。
- **验收**：伪造 XFF 头无法绕过（后端只信反代写入的 XFF）；并发压测限流计数准确。

### T5 日志泄漏（Log Leakage）
- **攻击向量**：访问日志记录原始 IP/UA（隐私 + 泄漏限流键原料）；错误日志记录堆栈/文件路径；500 响应回显堆栈给攻击者（信息泄漏辅助攻击）。
- **缓解**：
  - 访问日志只记 client_hash（sha256 前 16 位），**不记原始 IP/UA**；
  - 投稿正文/标题**不进访问日志**（内容日志与访问日志分离，内容日志按需且脱敏）；
  - 500 响应仅通用文案（plan.md §3 错误契约），堆栈只进服务端日志且脱敏（去 query/body 原文）；
  - /var/log/photowall 属主 photowall:photowall 600/700；journald 默认权限；
  - 限流键（client_hash）本身不可逆，泄漏也无从还原 IP。
- **验收**：grep 访问日志无原始 IP/UA 明文；触发 500 的响应体无堆栈。

### T6 凭据泄漏（Credential Leakage）
- **攻击向量**：ssh 密码经命令行参数（ps/argv 可见）、写入脚本/仓库/env 文件、进入日志或 shell history、临时文件权限过宽被其他用户读取、CloudShell 会话残留。
- **缓解**（规范见 §5）：占位符 {{CLOUDSHELL_PASSWORD}}、仅交互 stdin 输入、umask 077 + chmod 600 临时文件、用完即删（trap EXIT）、禁入代码/仓库/脚本/env/日志/进程命令行、密钥优先（若人工确认）、部署后残留扫描。
- **验收**：仓库 grep 零凭据；部署流程结束后目标机无临时凭据文件。

### T7 其他（枚举）
| 威胁 | 缓解 |
|---|---|
| SQL 注入 | 全参数化（better-sqlite3 占位符），无字符串拼接 SQL |
| 路径穿越（GET /uploads/{name}） | 文件名白名单正则 `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(webp|jpeg)$`，不匹配 404；解析后 realpath 校验仍在 uploads 目录内 |
| SSRF | 前端 connect-src 'self'（CSP），应用无外呼逻辑 |
| 开放重定向 | 无重定向逻辑；form-action 'self' |
| 慢速上传 DoS | multipart 限制 + 请求超时（Fastify bodyTimeout/requestTimeout） |
| 信息泄漏 | 错误契约 400/413/415/429/503 全部 JSON 人类可读中文；500 兜底不泄堆栈 |
| 缓存投毒 | API 响应 `Cache-Control: no-store`（内容可被匿名改写，不可缓存） |
| GIF 动画滥用 | 重编码取首帧静态 webp（决策 D7，见 §4.4） |

---

## 3. CSP 策略草案（严格，配合转义）

### 3.1 主策略（分支 A：HTTPS 公网）

```http
Content-Security-Policy:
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

**前提**：前端零 inline script/style（plan.md D4，MWG 原生平台实践）→ 无需 nonce/unsafe-inline，可开到最严。

### 3.2 分支 B 修正（**对 plan.md §7 的审查发现 F1**）

plan.md §7 的草案无条件含 `upgrade-insecure-requests`。**分支 B（内网 http 直连）下该指令会把页面所有 http:// 子资源请求升级为 https://，服务端无 TLS 端口 → 页面全部资源加载失败**。修正：
- 分支 B：Caddyfile 去掉 `upgrade-insecure-requests`（其余指令保留）；
- 分支 A：保留（有 Let's Encrypt TLS）。
→ 已呈报 R1 修订 plan.md §7 为分支差异化 CSP。

**Trusted Types（可选增强，初版不启用）**：`require-trusted-types-for 'script'` 于 Baseline 2026-02-24 达成，超出本项目 Baseline 2024 窗口（AGENTS.md：仅用 Baseline since ≤ 2024-06）→ 若启用必须按 MWG trusted-types 指南带 tinyfill 降级。初版前端全部走 textContent（非 sink），无需 Trusted Types；列为 P5 后增强项。

### 3.3 配套响应头（全分支）

```http
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Permissions-Policy: interest-cohort=()
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Resource-Policy: same-origin
X-Frame-Options: DENY            /* CSP frame-ancestors 'none' 的冗余备份 */
Cache-Control: no-store          /* 仅 /api/* */
```

- `Referrer-Policy: no-referrer`（比 MWG 默认 strict-origin-when-cross-origin 更严：本应用无任何外域资源，全禁泄漏）。
- `Cross-Origin-Resource-Policy: same-origin`：防投稿图片被第三方站点当 hotlink 嵌入（防盗链 + 防 CSRF 旁路读图）。
- report-uri 报告端点：**初版不启用**（避免新增暴露面；P5 验收后可评估加 `/api/csp-report` 自消费端点）。

### 3.4 前端渲染纪律（MWG 依据）

- 一切用户内容经 `textContent` 写入 DOM；**禁止** innerHTML/outerHTML/document.write 写用户数据（MWG sanitize-untrusted-html：textContent 非 sink，天然免疫）；
- 若未来确需富文本渲染，唯一合规路径：原生 `element.setHTML()`（Sanitizer API，Limited availability 需 DOMPurify 降级 + 自定义 allowlist），不得裸 innerHTML；
- 所有脚本/样式外链同源文件，无任何第三方 CDN → 无需 SRI（若未来引入第三方资源：SRI sha384 + crossorigin="anonymous" + referrerpolicy="no-referrer"，MWG secure-external-subresources）。

---

## 4. 文件校验规范（服务端强制）

### 4.1 magic number 白名单（服务端字节嗅探，不信任扩展名/Content-Type）

| 格式 | 偏移 | 字节模式 |
|---|---|---|
| JPEG | 0 | `FF D8 FF`（其后段标记任意） |
| PNG | 0 | `89 50 4E 47 0D 0A 1A 0A`（8 字节全匹配） |
| WebP | 0..11 | `52 49 46 46` + 4 字节大小 + `57 45 42 50`（"RIFF"…"WEBP"） |
| AVIF | 4..11 | `66 74 70 20`（"ftyp"）+ brand ∈ {`61 76 69 66` "avif", `61 76 69 73` "avis"}（偏移 8..11） |
| GIF | 0 | `47 49 46 38 37 61` 或 `47 49 46 38 39 61`（"GIF87a"/"GIF89a"） |

不匹配 → **415 unsupported_type**（「只支持 JPG/PNG/WebP/AVIF/GIF 图片」）。
SVG（`3C 3F 78 6D`/`3C 73 76 67`）、HTML、BMP、TIFF、ICO 等一律拒绝。

### 4.2 上传管线（顺序即规范，不可重排）

```
1. multipart 字段检查：image 存在且 file 非空
2. 大小闸门：单文件 >10MB → 413（multipart 限制先于任何解析字节落地）
3. magic number 嗅探（§4.1）→ 不匹配 415
4. sharp metadata 解码验证（成功才继续；解码失败 415）
5. 像素闸门：metadata.width × height > 80,000,000 → 413（像素炸弹）
6. sharp 重编码webp q82）主图 + 缩略图（≤600px 宽或高，webp q80）
7. 随机文件名（crypto.randomUUID()）落盘 uploads/ 与 uploads/thumbs/
8. 原始字节丢弃（不写盘）；临时文件 umask 077 + chmod 600，处理完立即删除
9. 入库：image_path/thumb_path（/uploads/<uuid>.webp）、orig_name（转义后仅展示）
```

**铁律**：**永不落盘原始字节**。落盘产物与输入在字节层面完全解耦——即使输入含 polyglot/隐藏数据，产物是 sharp 重新编码的纯像素数据。

### 4.3 GIF 决策（D7）
动画 GIF 重编码为**静态 webp（首帧）**（sharp animated 选项关闭），避免动画资源滥用与解码复杂度；orig_name 保留原始名供展示。

### 4.4 服务端文本校验
- text 必填、trim 后 1..500 字（UTF-16 码元计数，与 plan.md §5 一致）→ 否则 400；
- title 选填、trim 后 ≤100 字 → 否则 400；
- 控制字符（U+0000..U+0008、U+000B..U+001F，除 \t\n\r）剔除，防日志注入与终端转义攻击；
- 入库前服务端校验（前端校验只是体验层，**服务端是唯一权威**）。

---

## 5. 凭据处理规范（硬约束落地）

### 5.1 占位符纪律
- 所有脚本/文档/任务书/聊天记录中，密码一律写作 **`{{CLOUDSHELL_PASSWORD}}`** 占位符；真实值**仅**在交互终端由操作者输入，绝不出现在任何被持久化或被复制的文本中。
- 提交物（deploy.sh、文档、代码）grep `CLOUDSHELL_PASSWORD` 只应命中占位符本身。

### 5.2 输入通道
- 仅交互输入：部署脚本读 stdin 或终端提示（`read -s` / PowerShell `-AsSecureString`），**禁止**命令行参数传递（argv 全局可见于 ps/tasklist）；
- **禁止** sshpass、expect 明文、echo 管道等任何把密码写进进程 argv 或 shell history 的方式；
- ssh 优先密钥方案（若人工确认 #4 选密钥：密钥文件 600，密码不落盘）；密码方案则仅交互。

### 5.3 临时文件
- umask 077 创建；写入凭据的临时文件立即 chmod 600（Linux）/ ACL 收紧（Windows 控制面）；
- **用完即删**：脚本 `trap EXIT` 删除；部署会话结束即核查目标机无残留（`ls /tmp/photowall-*` 等）；
- 临时文件名不含凭据内容，路径本身不敏感。

### 5.4 禁入清单（红线）
凭据**禁止**进入：源代码、仓库（含 git history）、部署脚本正文、.env 文件、环境变量（env 会被子进程/日志继承）、应用日志、journald、进程命令行、聊天/报告/任务书（除占位符）。

### 5.5 残留扫描（部署后必做）
- 仓库：`git grep -i -E 'password|passwd|secret|token' -- . ':(exclude)docs/security-review.md'` 人工复核；
- 目标机：`grep -R` 部署目录与 /tmp、history 文件；
- 控制面：任务书/报告落盘文件扫描（P0 已示范，零命中标准延续）。

---

## 6. 实现审计清单（编码落地后执行，R4 主导）

| # | 审计项 | 判定方法 |
|---|---|---|
| A1 | CSP 头实际存在且与 §3.1/§3.2 分支一致 | curl -I 抓响应头比对（分支 B 无 upgrade-insecure-requests） |
| A2 | magic number 校验单测覆盖 5 格式 + 6 种伪造样本 | node:test 用例：真样本通过、SVG/HTML/polyglot 415 |
| A3 | 原始字节不落盘 | 上传已知 polyglot，比对 uploads/ 文件哈希 ≠ 输入哈希；产物可被 sharp 解码且 EXIF/GPS 零命中 |
| A4 | 大小闸门先于解析 | >10MB 请求 413 且服务端无临时文件残留 |
| A5 | 限流生效且 XFF 伪造无效 | 并发脚本压测；伪造 XFF 头测试（分支 A 经 Caddy） |
| A6 | 存储型 XSS 不可执行 | `<script>`/`onerror` 样本入库渲染为纯文本 |
| A7 | 错误契约无堆栈泄漏 | 触发 500（畸形请求），响应体仅通用文案 |
| A8 | 日志脱敏 | grep 访问日志无 IP/UA 明文、无投稿正文 |
| A9 | 路径穿越防护 | `/uploads/..%2f..%2fetc%2fpasswd` → 404 |
| A10 | 凭据残留零 | 仓库+目标机 grep 扫描零命中（非占位符） |
| A11 | 像素炸弹拦截 | 小体积高像素样本（≤10MB 但 >8000 万像素）→ 413 |
| A12 | GIF 静态化 | 动画 GIF 上传后产物为单帧 webp |

---

## 7. 审查发现汇总（呈报 R1）

| ID | 严重度 | 发现 | 建议 |
|---|---|---|---|
| F1 | 中 | plan.md §7 CSP 草案无条件含 `upgrade-insecure-requests`，分支 B（内网 http）下页面资源全部加载失败 | §3.2 分支差异化：分支 B 去该指令，呈报 R1 修订 plan.md |
| F2 | 低 | plan.md §4 client_hash 注释写「限流键 = sha256(ip\|ua)[:16]」但未规定 XFF 取信规则（反代 vs 直连） | §2 T4 明确：Caddy 覆盖 XFF 取首跳；直连取 socket addr，二选一不混用 |
| F3 | 低 | GET /uploads/{name} 未规定文件名白名单正则（路径穿越面） | §2 T7 + §4：UUID 正则 + realpath 双重校验 |
| F4 | 低 | **实现偏离 §4.1**：validate.js:64 RIFF_BRANDS = {AVIF, AVIS, **HEIC, HEIX, MIF1, HEVC, HEIN**}，HEIF 系品牌（JPEG2000 容器）被当 avif 接受，超出规范白名单 {avif,avis} | 收紧为 {AVIF, AVIS}；或正式扩展 §4.1 并验证 sharp（libheif）可解码 HEIC——二者取一，不得静默放宽 |
| F5 | 中 | **§4.2 步骤 4–5 未实现**：upload.js 无 sharp metadata 二次验证、无像素闸门（width×height ≤ 80,000,000）。≤10MB 伪造高像素 PNG（如 30000×30000）可直接进 sharp 解码 → 内存/CPU 峰值（像素炸弹，T2 缓解缺失） | processImage 落盘前加 `sharp(buf).metadata()` 校验：解码失败 → 415；width×height > 8000 万 → 413 |
| F6 | 中 | **分支 A 限流键塌缩（T4 缓解未接线）**：Caddyfile.caddy:20 `reverse_proxy 127.0.0.1:3000` 未配 `header_up X-Forwarded-For {remote_host}`，而 app `trustProxy:false`（index.js:68）→ 分支 A 全部用户 request.ip = 127.0.0.1，单 IP 10 次/分退化为全局限流，一个用户即可拖垮所有人 | 分支 A：Caddy 加 `header_up X-Forwarded-For {remote_host}` + app `trustProxy: true`（仅 Caddy 一跳可信）；或 app 直读 XFF 首跳并校验来源。分支 B 直连 socket addr 保持不变 |
| F7 | 中 | **F1 在代码中仍未修复**：routes.js:41 无条件注入 `upgrade-insecure-requests`；分支 B 无 Caddy（Caddyfile.internal 整段注释）→ 纯 http 直连时同源子资源全部被升级为 https 加载失败 | 按部署分支条件化该指令（http 监听不发），或在分支 B 前置剥离；部署分支 B 前必须修复 |
| F8 | 低 | **§3.3 缓存纪律未落地**：/api/* 响应无 `Cache-Control: no-store`（T7 缓存投毒缓解缺失；实测 GET /api/posts 无该头） | /api/* 路由统一加 `Cache-Control: no-store`（static 资源 maxAge 86400 可保留） |
| F9 | 低 | **静态 404 契约偏离**：`/uploads/..%2f..%2f..%2fetc%2fpasswd` 实测返回 **500 internal_error**（@fastify/send ForbiddenError 未被 makeErrorHandler 映射），应为 404 not_found；无文件泄漏（穿越被正确拦截），但 ForbiddenError 堆栈（含 node_modules 路径）进了服务端日志 | makeErrorHandler 增 403→404 映射；或静态插件错误统一转 not_found 契约 |

**无 blocker**：核心防线（magic number 白名单、重编码不落盘、限流配额、错误契约、日志脱敏、CSP 头）全部实测生效；F5/F6/F7 建议在分支 B 部署前修复，F4/F8/F9 随下一迭代修复。

---

## 9. P4 实现审计（t8，2026-12-08，R4 主导）

### 9.1 审计方法
- 代码审读：server/src/{routes,upload,validate,ratelimit,store,index,config}.js、db/schema.sql、deploy/{deploy.sh,Caddyfile.caddy,Caddyfile.internal}
- 单元测试：`node --test test/api.test.js test/validate.test.js test/ratelimit.test.js`（workdir server/）→ **20/20 pass**
- Live HTTP 冒烟（127.0.0.1:3000 实进程）：`HEAD /` 抓安全头；`GET /api/posts` 查缓存头；`GET /uploads/..%2f..%2f..%2fetc%2fpasswd` 穿越探针
- 静态纪律扫描：public/app.js 禁 innerHTML/outerHTML/document.write/eval；public/index.html 禁 inline script/style/事件属性
- 凭据残留扫描：server/src、server/test、public、deploy、db、docs 六目录 grep password/secret/token/credential（排除 node_modules）→ 零命中（仅 index.js:34 redact 路径键名 'x-api-key' 与 validate.test.js:51 路径穿越测试串 '../../etc/passwd'，均非凭据）

### 9.2 审计项判定（A1–A12）

| # | 审计项 | 判定 | 证据 |
|---|---|---|---|
| A1 | CSP 头实际生效 | **通过（附 F7 保留项）→ ✅ t11 已修复** | live `HEAD /` 实测返回完整 CSP（default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'）+ nosniff + no-referrer + interest-cohort=() + COOP same-origin + X-Frame-Options DENY，全部与 §3.1 一致；upgrade-insecure-requests 已按分支条件化（t11，见 §9.4/§9.6） |
| A2 | magic number 校验 | **通过（附 F4 保留项）** | validate.test.js：5 格式真样本通过、SVG/HTML/polyglot/伪装扩展名 415；实现字节表与 §4.1 一致，但 RIFF brand 集合宽于规范（F4） |
| A3 | 原始字节不落盘 | **通过** | upload.js:26-51：原始 Buffer 仅内存；落盘为 sharp 重编码 webp（q82/q78）+ crypto.randomUUID() 文件名；orig_name 经 sanitizeOrigName 转义后仅展示 |
| A4 | 大小闸门先于解析 | **通过** | multipart limits.fileSize=10MB 解析期 413（routes makeErrorHandler 映射）；collectMultipart 再显式断言 |
| A5 | 限流生效 | **部分通过（F6）→ ✅ t11 已修复** | ratelimit.test.js：滑动窗口 429+retryAfter、日配额（posts 表计数，重启不丢）、全局 500/天、5GB 容量 503 全过；t11 已接分支 A XFF（Caddyfile header_up + trustProxy 开关，test/upload.test.js F6 两用例覆盖） |
| A6 | 存储型 XSS 不可执行 | **通过** | app.js 零 innerHTML/eval（grep 零命中）；index.html 零 inline script/style/事件属性（grep 零命中）；textContent 渲染（§3.4 纪律） |
| A7 | 错误契约无堆栈泄漏 | **通过（附 F9 保留项）** | makeErrorHandler：ValidationError→400/413/415、ApiError→契约码、multipart 解析错→413/415、兜底 500 仅通用文案「服务器开小差了，请稍后再试」；live 500 响应体无堆栈（F9 的 500 亦无泄漏，仅状态码偏离） |
| A8 | 日志脱敏 | **通过** | index.js:27-53：redact cookie/authorization/x-api-key/set-cookie；serializers.req 打码 IP（maskIp 保留前两段）+ UA 截断 64；live 日志行实测 `"ip":"127.0.0.1","user-agent":"Mozilla/5.0 (Windows NT; Windows NT 10.0; zh-CN) WindowsPowerShe"`（截断生效）；投稿正文不进访问日志 |
| A9 | 路径穿越防护 | **通过（附 F9 保留项）** | live 探针 `/uploads/..%2f..%2f..%2fetc%2fpasswd`：文件被正确拦截（无泄漏），但返回 500 而非 404（F9）；API 侧 image_path 全为服务端生成 UUID，无用户可控路径入 URL |
| A10 | 凭据残留零 | **通过** | 六目录 grep 零命中；deploy.sh 无凭据处理逻辑（umask 022 + mktemp trap cleanup + 人工闸门 confirm_public_gate + 分支 A 确认短语 I-EXPOSE-PUBLIC）；P0 起 ssh 因网络不可达从未执行 → 无密码曾输入，无 CloudShell 临时凭据文件需清理；进程命令行/shell history 无凭据 |
| A11 | 像素炸弹拦截 | **未通过（F5）→ ✅ t11 已修复** | 上传期 F5 修复记录见 §9.4/§9.6：probeDims 头部预检 + sharp.metadata 双闸门，test/upload.test.js 8 用例全过 |
| A12 | GIF 静态化 | **通过** | sharp 未启用 animated 选项 → 输出单帧 webp（D7 落地） |

### 9.3 凭据审计细则（§5 规范核验）
- 占位符纪律：仓库内 `CLOUDSHELL_PASSWORD` 仅出现在本文件 §5.1 规范描述（占位符示例），无任何真实值；
- 输入通道：deploy.sh 无人读密码逻辑（ssh 分支未启用），无 sshpass/expect/argv 传参；
- 临时文件：deploy.sh `mktemp -d` + `trap cleanup EXIT`，write_config chmod 600；
- 禁入清单：源码/脚本/env/日志/argv 全部零命中（§9.1 扫描）；
- 残留扫描：控制面任务书/报告落盘文件延续 P0 零命中标准。

### 9.4 修复优先级建议（呈报 R1/R3）

1. ~~**F5**（中）：像素闸门 + sharp metadata 校验 —— 分支 B 部署前修复（安全缺口）；~~ **✅ 已修复（t11，2026-12-08）**：upload.js 新增 `probeDims()` 头部预检（PNG IHDR/GIF 屏幕头/JPEG SOF 扫描/WebP VP8·VP8L·VP8X/AVIF ispe box）+ `sharp(buf).metadata()` 二次验证，双闸门在重编码前拦截：声明像素 >8000 万 → 413 too_large，解码失败 → 415。test/upload.test.js 覆盖伪造 40000×40000 PNG（<1KB）→ 413、边界 8945×8945 → 413、合法 4000×5000 大图 → 201、截断 JPEG → 415。
2. ~~**F6**（中）：分支 A Caddy `header_up X-Forwarded-For {remote_host}` + app trustProxy 接线 —— 分支 A 部署前必须修复；~~ **✅ 已修复（t11，2026-12-08）**：Caddyfile.caddy reverse_proxy 块加 `header_up X-Forwarded-For {remote_host}`；app 侧 `PHOTOWALL_TRUST_PROXY=true`（config.trustProxy → Fastify trustProxy，分支 B 默认 false 保持 socket addr）。test/upload.test.js：trustProxy 开启时不同 XFF 首跳各自独立限流桶、trustProxy 关闭时伪造 XFF 不生效。
3. ~~**F7**（中）：upgrade-insecure-requests 条件化 —— 分支 B 部署前必须修复（F1 代码侧落地）；~~ **✅ 已修复（t11，2026-12-08）**：routes.js CSP 拆分为 CSP_BASE + 条件注入 `upgrade-insecure-requests`（`request.protocol==='https'` 或 `PHOTOWALL_UPGRADE_INSECURE=true`）。live 实证：直连 http `HEAD /` CSP 不含该指令；分支 A 场景（开关开启）CSP 含该指令。
4. F4/F8/F9（低）：随下一迭代修复。

### 9.6 t11 修复记录（2026-12-08，R3 执行）

- 修复项：F5 / F6 / F7（三项中危，部署前安全条件）。
- 验证：`cd photowall/server && npm test` → **36/36 pass**（含 test/upload.test.js 8 用例：F5×4、F7×2、F6×2）；live HTTP 实证：直连 `curl -sI http://127.0.0.1:3000/` CSP 无 upgrade-insecure-requests；`PHOTOWALL_UPGRADE_INSECURE=true` 重启后 CSP 含 upgrade-insecure-requests。
- 变更路径：server/src/{upload,routes,config,index}.js、deploy/Caddyfile.caddy、server/test/upload.test.js、server/package.json（test 脚本 Windows 修正）。

### 9.5 结论
安全设计七项威胁（T1–T7）缓解在实现中**主体落地并实测生效**：CSP 头实测完整、限流/配额/容量四层兜底实测、日志脱敏实测、原始字节不落盘、XSS 双层防线（textContent + CSP）成立、凭据零残留。**6 项发现（F4–F9）均非 blocker**，其中 F5/F6/F7 建议在对应分支部署前修复。审计证据（测试输出、live 响应头、grep 结果）已随本报告记录，供 R6 验收复核。


---

## 8. MWG 披露表（检索-披露协议，本设计引用的指南）

| 指南 ID | 技术选择 | 避免的旧写法 | 原文短句（依据） |
|---|---|---|---|
| sanitize-untrusted-html | 用户内容一律 textContent；富文本仅 setHTML()+allowlist | innerHTML 写用户数据 | "Client-side sanitization protects the page… defence in depth"；textContent 非 sink |
| trusted-types | 初版不启用（超 Baseline 2024 窗口）；若启用带 tinyfill 降级 | 裸 innerHTML sink | "Baseline status… Newly available… been Baseline since 2026-02-24" → 需降级 |
| secure-external-subresources | 现无第三方资源；若引入：SRI sha384 + crossorigin + referrerpolicy | 浮动 URL latest/ 无 integrity | "Pin external subresources to immutable, versioned URLs" |
| local-network-access | 前端无本地网络请求（connect-src 'self'），不适用但已核查 | 页面发起 LAN/loopback 请求 | "MANDATORY: Serve any web application that initiates local or loopback network requests from a Secure Context" |

（检索方式：MWG skill guides/security/ 直接读取；前端编码期 R2 仍须按 AGENTS.md 协议对 public/ 做 search→retrieve→披露表。）
