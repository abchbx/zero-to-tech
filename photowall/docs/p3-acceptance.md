# P3 本机测试验收报告（t6 / R6 验收）

**验收人**：r6-acceptance
**日期**：2026-12-08
**范围**：photowall/server 单元/接口测试 + 端到端安全用例（真实服务进程 + headless Chrome）
**结论**：**通过（28/28 全部通过）**，附 2 项已移交 R3/R4 的非阻塞发现（F-AC1/F-AC2，对应 security-review.md F9/F8）。

---

## 1. 验收清单逐条核对

| # | 验收项 | 结果 | 证据 |
|---|---|---|---|
| 1 | 单元/接口测试全部通过 | ✅ passed | `node --test` 20/20（api/ratelimit/validate 三文件） |
| 2 | 上传 .exe 伪装 .png 被拒 | ✅ passed | E2E-1：415 unsupported_type，uploads 目录零落盘 |
| 3 | 超 10MB 被拒并给友好提示 | ✅ passed | E2E-2：413 too_large，message 含「压缩到 10MB」，零落盘残留 |
| 4 | 文字含 `<script>alert(1)</script>` 被转义不执行 | ✅ passed | E2E-3：API 入库原样；headless Chrome dump-dom 中为 `&lt;script&gt;` 文本节点，无可执行元素 |
| 5 | 单 IP 超频被友好拒绝 | ✅ passed | E2E-4：默认 10 次/分，第 11 次起 429 rate_limited + retryAfter +「投得太勤」 |
| 6 | 单 IP 超日配额被友好拒绝 | ✅ passed | E2E-5：配额 3 时第 4 次 429 + retryAfter |
| 7 | 上传→列表可见→刷新仍在 | ✅ passed | E2E-6：/api/posts 返回 2 篇，时间倒序，image_url 直出 200 image/webp |
| 8 | 重启服务数据仍在 | ✅ passed | E2E-6：同 PHOTOWALL_ROOT 重启后 posts 数/文本/图片路径不变，uploads 产物仍在 |
| 9 | （扩展）路径穿越无内容泄漏 | ✅ passed（安全属性） | E2E-7：6 种穿越变体均无内容泄漏、不返回 200；契约差距见 F-AC1 |
| 10 | （扩展）XFF 伪造不绕过限流 | ✅ passed | E2E-8：trustProxy=false，轮换伪造 XFF 仍按 socket 地址限流 |

## 2. 测试执行明细

### 2.1 单元/接口测试（既有，20/20）

- `test/api.test.js`：上传 happy path、校验（text 必填/长度、title 选填）、错误契约（400/413/415/429/503 统一 JSON）、图片管线（重编码 webp、缩略、EXIF 剥离、随机 UUID 文件名、原始字节不落盘）、列表分页（游标、时间倒序）。
- `test/ratelimit.test.js`：滑动窗口 429+retryAfter、日配额（重启不丢）、全局 500/天、5GB 容量 503、限流键 sha256(ip|ua)[:16]。
- `test/validate.test.js`：魔数嗅探白名单（不信任扩展名/Content-Type）。

### 2.2 端到端安全用例（本任务新建 8 个，8/8）

`test/e2e-security.test.js`：spawn 真实 `node src/index.js` 进程（127.0.0.1 监听），HTTP 直发请求；E2E-3 用 headless Chrome `--dump-dom` 验证浏览器级渲染。端口动态分配（`PHOTOWALL_PORT=0` + 从 stdout 解析 listening 行），规避固定端口被外部临时连接占用的竞态（首次全量跑 E2E-2 曾因此超时，已定位并修复）。

| 用例 | 验证内容 |
|---|---|
| E2E-1 | MZ 头 PE 字节伪装 .png → 415，uploads 目录 walk 后为空（原始字节永不落盘） |
| E2E-2 | 11MB PNG 魔数开头 → 413 + 友好文案，零落盘残留 |
| E2E-3 | `<script>alert(1)</script>`：API 原样返回；Chrome DOM 中为转义文本节点，无可执行 script 元素 |
| E2E-4 | 默认限流：前 10 次 201，第 11/12 次 429 + code/message/retryAfter |
| E2E-5 | 日配额=3：第 4 次 429 + retryAfter |
| E2E-6 | 带图+纯文字各 1 篇 → 列表可见 → 停服 → 同 root 重启 → 数据/图片仍在 |
| E2E-7 | 6 种 `/uploads` 穿越变体（含 thumbs 相对路径、etc/passwd）：无内容泄漏、不 200；对照正常文件 200 |
| E2E-8 | 12 次轮换伪造 `X-Forwarded-For`：仍按 socket 地址限流（第 11 次起 429） |

## 3. 发现与移交

| 发现 | 级别 | 描述 | 处置 |
|---|---|---|---|
| F-AC1（对应 security-review.md **F9**） | 低（契约差距，非安全漏洞） | `/uploads/..%2f...` 穿越探测返回 **500 internal_error** 而非 404 not_found（@fastify/send ForbiddenError 未被 makeErrorHandler 映射），服务端日志留异常栈。**安全属性成立**：探针证实 root 下 secret-file 零内容泄漏、穿越被正确拦截 | 移交 R3/R4：makeErrorHandler 增 403→404 映射，随下一迭代修复；**不阻塞 P3 验收** |
| F-AC2（对应 security-review.md **F8**） | 低（设计-实现差距） | security-review.md §3.3 要求 `/api/*` 带 `Cache-Control: no-store`（T7 缓存投毒缓解），routes.js 未实现（grep 确认仅 index.js 注释提及） | 移交 R3：/api/* 路由统一加 no-store；static maxAge 保留；不阻塞 P3 |

两项均为 security-review 已登记的低级别项，核心防线（魔数白名单、重编码不落盘、限流配额、错误契约、日志脱敏、CSP）全部实测生效。

## 4. 复现命令与结果

在 `photowall/server` 目录下：

```
node --check test/e2e-security.test.js        # exit 0
node --test                                   # 28/28 pass, 0 fail
node --test test/e2e-security.test.js         # 8/8 pass, 0 fail
```

全量输出摘要：`ℹ tests 28 / pass 28 / fail 0 / duration_ms ≈ 36.5s`。

E2E-7 记录：`[finding F-AC1] traversal statuses: 500,404,500,500,500,500`（无泄漏，全部非 200）。

## 5. 结论

P3 本机测试验收**通过**：单元/接口 20/20、端到端安全 8/8 全绿；验收清单 10 条逐条满足（含 2 条扩展安全属性）。2 项低级别契约/设计差距已按流程移交 R3/R4，不阻塞 P4 部署准备。
