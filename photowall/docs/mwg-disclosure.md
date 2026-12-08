# MWG 披露表 — photowall 前端（public/）v2

按 AGENTS.md「Modern Web Guidance 协议」交付：每次编写 HTML/CSS/JS 前先 search（2–5 个英文行为词）→ retrieve → 依指南实现（含坑点与降级）。本表为交付物之一，格式：指南 ID | 技术选择 | 避免的旧写法 | 原文短句。

## 检索记录（search → retrieve）

### v1（初版，t4）

| # | search 查询（英文行为词） | 检索到的指南 |
| --- | --- | --- |
| 1 | light dismiss dialog modal backdrop | light-dismiss-a-dialog, dialog, animate-to-from-top-layer, html, accessibility |
| 2 | responsive image lazy loading | optimize-image-priority, skeleton, responsive-design, css-layout |
| 3 | form file upload drag paste validation | forms, validate-input-after-interaction, drag-and-drop |
| 4 | container query size aware styling | size-aware-styling, fluid-scaling, responsive-design |
| 5 | scroll driven animation view transition | motion, scroll-entry-exit-effects, same-document-transitions |
| 6 | interaction responsiveness long task input | break-up-long-tasks, identify-inp-causes, performance |
| 7 | prefers reduced motion animation | motion |
| 8 | focus visible keyboard navigation | accessibility, natural-interactions |

### v2（重写，t12：现代美观 + 投稿流程修复）

| # | search 查询（英文行为词） | 检索到的指南 |
| --- | --- | --- |
| 9 | dark mode color scheme user preference | dark-mode-toggle, component-specific-light-dark-theme, dark-mode, color, selector-atrule-combinations, accessibility, brand-consistent-forms, adapt-scrollbar-to-contrast-preferences, css, browser-ui-theming |
| 10 | gradient background visual design modern aesthetic | visual-effects, css, custom-text-decorations, progress-ring, color, teaser, complex-shapes, reduce-style-repetition, css-layout, shaped-cutouts |
| 11 | masonry card feed layout responsive columns | css-layout, card, interactions-in-complex-layouts, responsive-table, responsive-design, content-based-styling, size-aware-styling, form-factor-adaptation, stack-drill-down, carousel |

## 披露表（v2 新增指南）

| 指南 ID | 技术选择（实现） | 避免的旧写法 | 原文短句（要点摘录） |
| --- | --- | --- | --- |
| dark-mode | `<head>` 加 `<meta name="color-scheme" content="light dark">`；`:root { color-scheme: light dark }`；oklch 令牌全部经 `light-dark()` 取色，`@media (prefers-color-scheme: dark)` 回退分支同步覆盖 `--brand-a/--brand-b`（防 `light-dark()` 不支持时品牌色不翻） | 硬编码浅色主题 + `@media dark` 整页覆写；只改背景不改表单控件 | "MANDATORY: meta color-scheme light dark in head"；"MANDATORY: :root color-scheme:light dark"；"light-dark() … with prefers-color-scheme fallback MANDATORY" |
| color | 正文对比度 ≥4.5:1、大字/图标 ≥3:1（oklch 令牌经 WCAG 校验）；状态从不只靠颜色（错误同时有文字+图标语义）；`color-mix(in oklab, …)` 统一混色，**禁 oklch 中性混色**（Chromium bug） | oklch 里混中性灰；仅用红/绿表错误 | "4.5:1 text / 3:1 large text and icons"；"DON'T convey state by color alone"；"color-mix in oklab default, never in oklch with neutrals" |
| visual-effects | 页头品牌渐变 `linear-gradient(in oklab, …)`，配 `--in-oklab` 令牌 + `@supports not (background: --in-oklab)` 降级；`isolation: isolate` 防渐变层污染；卡片双层阴影（shadow-1/2） | 纯色平涂页头；单层硬阴影；mix-blend-mode 不加 isolate | "gradients in oklab default with --in-oklab token fallback"；"layered shadows"；"mix-blend-mode: isolate" |
| card | 卡片为 `li.post-card`（article 语义等价）；媒体为卡片**首个子元素**直挂 `img`（无 wrapper div），`aspect-ratio` + `object-fit: cover` 作用在 img 本身；卡片 `container-type: inline-size`；hover/focus 抬升阴影 | 媒体包一层 `.media` div；img 无 aspect-ratio 导致布局抖动 | "media first child … NO wrapper"；"aspect-ratio + object-fit: cover on img itself"；"container-type:inline-size on card" |
| content-based-styling | `:has(> img.post-card__media)` 门控并排布局——**无图卡片永不预留缩略图列**；`@supports not selector(:has(*))` 降级用渲染期类 `.has-media`（JS 在 createCard 时打类） | 所有卡片一律预留左列（无图卡片留白）；仅媒体查询整页断点 | ":has() MANDATORY on container"；"scoped via :has(> img) so no-media cards never reserve column"；"@supports not selector(:has(*)) MANDATORY fallback" |
| brand-consistent-forms | `form, body { accent-color }` 与 `color-scheme: light dark` **组合使用**；accent 只染 checkbox/range/progress（我们的 dropzone 用 color-mix 边框，不依赖 accent）；与背景色对比 ≥3:1 | 表单 accent 与背景色过近；accent 单独替代 color-scheme | "DO combine with color-scheme light dark"；"don't use color close to bg, ≥3:1"；"accent-color only tints checkbox/radio/range/progress" |
| interactions-in-complex-layouts | 卡片 hover/focus 抬升用 transform + shadow（合成器友好）；放大按钮 `z-index:1` 浮于图上，键盘可达 | hover 改 width/top 触发布局重排 | "hover/focus style the card"（card 指南）；transform/opacity 合成器属性（motion 指南） |

## 披露表（v1 保留项，重写后仍适用）

| 指南 ID | 技术选择（实现） | 避免的旧写法 | 原文短句（要点摘录） |
| --- | --- | --- | --- |
| light-dismiss-a-dialog | `<dialog closedby="any">` + `showModal()`；不支持时 pointerdown/pointerup 坐标检测降级 `dialog.close()` | `role="dialog"` + 手写 focus trap + Esc 监听 | "MANDATORY: closedby='any' + showModal()" |
| dialog | 原生 `<dialog>` + `showModal()`；`dialog:modal{overscroll-behavior:contain}` 与 `dialog::backdrop{…contain}`；`aria-labelledby` 命名；关闭后重置 `returnValue` | `role="dialog"`/`aria-modal`/inert 切换 | "Use the native `<dialog>` element … automatically traps focus" |
| animate-to-from-top-layer | `transition-property: display, opacity, overlay` + 独立 `transition-behavior: allow-discrete`；`@starting-style`；`[data-closing]` 退出 + `getAnimations` settle 后 `closeTopLayer()` | 一次性 `display:none` 切换；allow-discrete 写进简写 | "transition-behavior: allow-discrete … SEPARATE declaration" |
| optimize-image-priority | feed 卡片图 `loading="lazy"` + width/height；首屏无大图，不使用 fetchpriority | 首屏图加 lazy；所有图 fetchpriority=high | "DON'T apply loading='lazy' to above-the-fold" |
| skeleton | 骨架为真实 `li.post-card` 就地占位，`aria-busy="true" inert aria-hidden="true"`；播报元素在容器外，重复消息追加 `\u00A0`；微光仅 `no-preference` | 假 div 骨架；shape() 文本条（Baseline 2026-02-24，降级为实心 tone） | "style real semantic elements in place" |
| responsive-design | `aspect-ratio` 固定媒体区（CLS=0）；`clamp()` 字阶；`dvh` dialog 高度 | 固定 px 宽高；vw 直排字号 | "aspect-ratio for CLS" |
| forms | `<form>` 包裹；label for/id 先于控件；input=仅清除 / blur=检查 / submit=阻断聚焦首个无效；`:user-invalid` + `aria-invalid`；有效提交后禁用按钮；`role="status"` 播报结果 | 提交时一次性校验不给定位；innerHTML 渲染服务端数据 | "only after the user has finished their initial interaction"；"disable after valid submit" |
| size-aware-styling | 卡片 `container-type: inline-size` + `@container (min-width:34rem)` 并排；默认堆叠安全降级 | 仅整页媒体查询断点 | "MANDATORY container-type:inline-size on container" |
| motion | 滚动进入动画 `animation-timeline: view()` + `animation-range: entry`（opacity/scale）；`@supports` 探测 + IO 降级（仅 `no-preference`）；减弱动效保留终态、禁全局 duration hack | scroll 事件改 style；`animation-duration:0.01ms` 全局 | "NEVER global animation-duration:0.01ms"；"keep final state when disabling" |
| scroll-entry-exit-effects | entry/exit 双 `@keyframes` + fill backwards/forwards；`@supports ((animation-timeline: view()) and (animation-range: entry))` 渐进增强 | scroll-timeline-polyfill；无探测直接上 | "DO include feature detection … DO NOT use the scroll-timeline-polyfill" |
| same-document-transitions | 提交成功后 `startViewTransition()` 包裹 DOM 更新；`view-transition-name` 动态赋名、`finished.finally` 清理；DOM 更新后路由焦点到新卡片 | 手写 FLIP；transition name 常驻 | "MANDATORY: Wrap the update in startViewTransition"；"MANDATORY Accessibility Routing: Route focus" |
| break-up-long-tasks | 批量插入每 6 张 `scheduler.yield()`（50ms 预算）；`setTimeout(0)` Promise 降级 | 一次性插入全部 DOM | "scheduler.yield() with 50ms deadline budget in loops" |
| accessibility | 地标 header/main/footer、单一 main、单一 h1；skip link → `#main-content`（tabindex=-1）；label for/id 强制；alt 强制；`:focus-visible` outline；一页一 polite 一 assertive；目标 ≥24×24（表单 48px） | placeholder 当标签；正 tabindex；aria-hidden 焦点元素 | "ONE main per page"；":focus-visible … outline preferred" |
| html | `<!DOCTYPE html>` + `lang="zh-CN"` + viewport；`<button>` 动作、`<a>` 仅导航；`<progress>` 经 `--brand-hue` 自定义属性着色；无内联事件处理器 | div/span 模拟交互；inline onclick | "DON'T use inline event handlers (e.g., onclick)" |
| performance | `<script defer>`；无第三方脚本；`content-visibility:auto` + `contain-intrinsic-size:auto 20rem`；CSS 无 @import；服务端 webp≤600px | 头部大脚本；@import；无尺寸图片 | "content-visibility:auto … pair with contain-intrinsic-size" |

## 投稿流程修复记录（v2，对应「投稿不生效」反馈）

1. **201 Created 被拒收**：v1 `xhr.onload` 只认 `status === 200`；R3 实际返回 201 → 投稿"不生效"。v2 接受 `200 | 201`。
2. **`{post:{...}}` 信封被拒收**：v1 只认扁平 `{id,title,text,createdAt,image}`；v2 同时兼容扁平与 `.post` 信封（`onSubmitSuccess` 归一化）。
3. **服务端友好提示被丢弃**：v1 `errorMessage` 忽略 `data.message/data.error`，R3 的中文提示永远不显示。v2 优先展示服务端 `message`（429 追加"请等待 N 秒"）。
4. **无图投稿误报「图片太大」路径澄清**：客户端预检只拦 >10MB（提示含实际 MB 数）；服务端 413 表示处理后仍超限（"服务器拒绝了该图片（可能过大）"），不再把客户端预检文案误当服务端结论。
5. **纯文字投稿不再创建空进度条**：`progress` 仅在 `state.previewFile` 存在时插入。

## 降级与待确认项

1. **View Transitions（Baseline 2025-10-14）**：`startViewTransition` 不存在时直接 DOM 更新并路由焦点——符合指南"progressive enhancement"。**无冲突**。
2. **滚动驱动动画（Baseline 2026-10-27）**：超出 Baseline 2024 目标，按指南降级为 IntersectionObserver 脚本（仅 `no-preference` 运行）。**无冲突**。
3. **`:has()`（卡片并排门控 + dropzone 焦点环）**：`:has()` 为 Baseline 2023-12，达标；降级路径为渲染期 `.has-media` 类与 input 自身 outline。**已按渐进增强处理，无需人工确认**。
4. **`content-visibility: auto`（Baseline 2023-12，达标）**：卡片在 DOM 中对屏幕阅读器保持可达（已核对卡片无 aria-hidden）。
5. **CSP 零 inline**：全部脚本/样式外链，无 inline handler——与 plan.md D4 一致。
6. **暗色模式自动跟随系统**：未提供手动切换开关（dark-mode-toggle 指南的 toggle 组件本次未实现）；如需要人工确认再加。
