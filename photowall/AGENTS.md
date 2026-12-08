# AGENTS.md — photowall（公开图文投稿墙）

## 浏览器支持策略（Baseline 2024）

- 本项目所有 HTML/CSS/客户端 JS 一律以 **Baseline 2024** 为目标：仅使用 Baseline since ≤ 2024-06 的特性；未达标的特性必须按 Modern Web Guidance 指南的降级（fallback）建议实现。
- 配置见项目根 `.mwgrc`：`allowOriginTrials: false`、`allowVolatileFeatures: false`、`telemetry: false`。**不得**开启实验性 Origin Trial 或 volatile 特性；MWG 遥测保持关闭。

## Modern Web Guidance 协议（强制）

- 所有前端（public/）的 HTML/CSS/JS 编写前必须先 `search`（2–5 个英文行为词）→ `retrieve` → 依指南实现（含坑点与降级）→ 交付披露表（指南 ID | 技术选择 | 避免的旧写法 | 原文短句）。
- 禁止先写代码后补检索；禁止静默偏离指南，冲突写入待确认项。
- 工具：`npx -y modern-web-guidance@latest search|retrieve|legacy-scan`（skill 已安装于 `.agents/skills/modern-web-guidance`）。

## 硬约束（团队级）

- 匿名投稿：限流/配额/内容校验必须生效。
- 凭据仅交互输入，用完即删；禁止进入代码/仓库/脚本/env/日志/进程命令行。
- 公网暴露/防火墙/证书动作需人工确认闸门；内网可达 ≠ 上线。
