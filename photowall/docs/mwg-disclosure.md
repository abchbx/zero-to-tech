# MWG 披露表 — photowall 前端（public/）

按 AGENTS.md「Modern Web Guidance 协议」交付：每次编写 HTML/CSS/JS 前先 search（2–5 个英文行为词）→ retrieve → 依指南实现（含坑点与降级）。本表为交付物之一，格式：指南 ID | 技术选择 | 避免的旧写法 | 原文短句。

## 检索记录（search → retrieve）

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

## 披露表

| 指南 ID | 技术选择（实现） | 避免的旧写法 | 原文短句（要点摘录） |
| --- | --- | --- | --- |
| light-dismiss-a-dialog | `<dialog closedby="any">` + `showModal()`；不支持时 pointerdown/pointerup 坐标检测降级 `dialog.close()` | `role="dialog"` + 手写 focus trap + Esc 监听 | "MANDATORY: closedby='any' + showModal()"；fallback: `!('closedBy' in HTMLDialogElement.prototype)` |
| dialog | 原生 `<dialog>` + `showModal()`；`dialog:modal{overscroll-behavior:contain}` 与 `dialog::backdrop{overflow:hidden;overscroll-behavior:contain}`；`aria-labelledby` 命名；关闭按钮触发 `close()`，关闭后读取 `returnValue` 并重置（dialog 内含 figure 媒体，改用按钮+监听避免嵌套交互） | `role="dialog"`/`aria-modal`/inert 切换/手写焦点圈禁 | "Use the native `<dialog>` element … automatically traps focus"；"MANDATORY closedby" |
| animate-to-from-top-layer | `transition-property: display, opacity, overlay` + 独立 `transition-behavior: allow-discrete`；`@starting-style`；`[data-closing]` 退出动画 + `getAnimations` settle 后 `closeTopLayer()` | 一次性 `display:none` 切换；把 allow-discrete 写进 transition 简写 | "transition-behavior: allow-discrete … SEPARATE declaration, never inside the shorthand"；"overlay = Chrome/Edge only → Firefox/Safari exit fallback" |
| optimize-image-priority | feed 卡片图 `loading="lazy"` + width/height 属性；首屏 LCP（页头标题区）无大图，不使用 fetchpriority | 首屏图加 `loading="lazy"`；所有图 fetchpriority=high | "DON'T apply loading='lazy' to above-the-fold or hero images"；"fetchpriority='high' on the LCP image only" |
| skeleton | 骨架为真实 `li.post-card` 元素就地占位，`aria-busy="true" inert aria-hidden="true"`；`role="status"` 播报元素在容器外，重复消息追加 `\u00A0`；微光仅在 `no-preference` 下 | 假 div 骨架 + `role="status"` 放进骨架容器；shape() 文本条 | "style real semantic elements in place"；"role='status' element OUTSIDE container"；shape() 为 Baseline 2026-02-24 → 降级为实心 tone + border-radius + min-block-size |
| responsive-design | `aspect-ratio` 固定媒体区（CLS=0）；`clamp()` 字阶（最大 1.125× 最小）；`dvh` 用于 dialog 高度 | 固定 px 宽高；vw 直排字号 | "aspect-ratio for CLS"；"clamp() typography max 2.5× min" |
| forms | `<form>` 包裹控件；label for/id 先于控件；校验时机 input=仅清除 / blur=检查 / submit=阻断并聚焦首个无效；`:user-invalid` + `aria-invalid`；有效提交后禁用提交按钮防重复；`role="status"` 播报 AJAX 结果 | 提交时一次性校验全部且不给定位；提交按钮常禁；innerHTML 渲染服务端数据 | "Show form field validation feedback … only after the user has finished their initial interaction"；"disable after valid submit (double-post)" |
| size-aware-styling | 卡片自身 `container-type: inline-size` + `@container (min-width:30rem)` 图文并排；不支持时保持默认堆叠，另加 `@media` 降级 | 仅媒体查询的整页断点 | "MANDATORY container-type:inline-size on container"；"@container (min-width:N)" |
| drag-and-drop / paste | dropzone label 包裹隐藏 file input；dragenter/over/leave/drop 事件 + `is-dragover` 类；document paste 事件取 `clipboardData.items` 图片 | 拖拽区用 div+onclick 模拟；仅支持点击 | "Support dragging to … a container"（drag-and-drop 指南）；paste 经 `clipboardData.items` |
| motion | 滚动进入/退出效果用 `animation-timeline: view()` + `animation-range: entry, exit`（opacity/scale 合成器属性）；`@supports` 探测 + IntersectionObserver 降级；≤3 次/秒闪烁；无自动播放长动画 | scroll 事件里改 style；全局 `animation-duration:0.01ms` | "animation-timeline:scroll() for non-essential scroll effects"；"NEVER global animation-duration:0.01ms" |
| scroll-entry-exit-effects | `@keyframes` entry/exit 双动画 + `animation-fill-mode: backwards/forwards`；`@supports ((animation-timeline: view()) and (animation-range: entry))` 渐进增强，IO 降级脚本仅在 `no-preference` 运行 | scroll-timeline-polyfill；无特性探测直接上 | "Baseline since 2026-10-27 → fallback strategy typically required"；"DO include feature detection … DO NOT use the scroll-timeline-polyfill" |
| same-document-transitions | 提交成功后 `document.startViewTransition()` 把预览图 morph 进新卡片图；`view-transition-name` 动态赋名并在 `finished.finally` 清理；不支持时直接 DOM 更新 + 焦点路由 | 手写 FLIP 动画；transition name 常驻 | "MANDATORY: Wrap the update in startViewTransition"；"remove temporary view-transition-name values after the transition finishes"；"MANDATORY Accessibility Routing: Route focus" |
| break-up-long-tasks | 批量插入卡片每 6 张 `scheduler.yield()`（50ms 预算）；不支持时 `setTimeout(0)` Promise 降级 | 一次性插入全部 DOM；`setInterval` 轮询 | "scheduler.yield() with 50ms deadline budget in loops"；fallback `await new Promise(r=>setTimeout(r,0))` |
| identify-inp-causes | 仅 awareness：渲染分块 + yield；无外部测量库（vanilla 前端） | 引入 web-vitals 库做演示 | "measurement guidance — no external libs needed for our vanilla frontend" |
| accessibility | header/main/footer 地标、单一 main、单一 h1；skip link → `#main-content`（tabindex=-1）；label for/id 强制；alt 强制；`:focus-visible` outline 优先；live regions 每页一 polite 一 assertive；目标 ≥24×24（表单 48px） | placeholder 当标签；正 tabindex；aria-hidden 焦点元素；多个 main | "ONE main per page"；":focus-visible for focus styling, outline preferred"；"ONE polite + ONE assertive per page" |
| html | `<!DOCTYPE html>` + `lang="zh-CN"` + viewport；`<button>` 用于动作、`<a>` 仅导航；`<figure>/<figcaption>` 分组图片；`<progress>` 传 `--brand-hue` 自定义属性着色；无内联事件处理器 | div/span 模拟交互元素；inline onclick；内联 style 静态设计 | "DO use the standard HTML5 doctype"；"DON'T use inline event handlers (e.g., onclick)"；"use the style attribute to pass state to CSS via Custom Properties" |
| performance | `<script defer>`；无第三方脚本；`content-visibility:auto` + `contain-intrinsic-size:auto 20rem` 离屏卡片；CSS 无 @import；图片服务端已 webp≤600px | 头部大脚本；@import；无尺寸图片 | "DO use async or defer for all non-critical scripts"；"content-visibility:auto … pair with contain-intrinsic-size" |

## 降级与待确认项

1. **View Transitions（Baseline 2025-10-14）**：`startViewTransition` 不存在时直接 DOM 更新并路由焦点——符合指南"progressive enhancement"。**无冲突**。
2. **滚动驱动动画（Baseline 2026-10-27）**：超出 Baseline 2024 目标，按指南降级为 IntersectionObserver 脚本（仅 `no-preference` 运行）。**无冲突**。
3. **`:has()`（dropzone 焦点环）**：`:has()` 为 Baseline 2023-12，达标；但若目标浏览器过旧，焦点环退化为 input 自身 outline（input 自身有 `.visually-hidden` 样式，焦点环会显示在隐藏元素上）。**已按渐进增强处理，无需人工确认**。
4. **`content-visibility: auto`（Baseline 2023-12，达标）**：与 `aria-hidden` 骨架不冲突；卡片在 DOM 中对屏幕阅读器保持可达（指南 DON'T 提示已核对：卡片无 aria-hidden）。
5. **CSP 零 inline**：全部脚本/样式外链，无 inline handler——与 plan.md D4 一致。
