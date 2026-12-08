# P0 预检报告（Phase 0 Precheck）

执行：r1-architect · 任务 t1 [t_p0_precheck] · attempt b7228d25-1d34-47b5-b36f-e123cda7ad4d
日期：2026-12-08 · 仓库根：`D:\Program Files\photowall`（本机即 CloudShell/控制面）

> 边界声明：本报告仅预检。未写业务代码、未改防火墙、未做任何公网暴露动作。

---

## P0.1 环境探测（CloudShell/控制面）

| 项 | 结果 |
|---|---|
| OS | Microsoft Windows 10 专业版 10.0.19045（22H2）build 19045，AMD64 |
| 主机 | LENOVO 20407，主机名 COMPUTER，WorkGroup（非域） |
| Node | v24.18.0 ✅ |
| npm | 11.16.0 ✅（npx 同版本可用） |
| pnpm | 11.7.0 ✅ |
| curl | C:\Windows\system32\curl.exe ✅ |
| ssh/scp | OpenSSH（C:\Program Files\OpenSSH\）✅ |
| git | C:\Users\Administrator\.local\tools\git\cmd\git.exe ✅ |
| tar | C:\Windows\system32\tar.exe ✅ |
| docker | ❌ 未安装 |
| rsync | ❌ Windows 无（部署改用 scp/tar 打包） |
| 磁盘 | C: 228.5GB 总/124.0GB 可用（54%）；D: 665.3GB 总/439.0GB 可用（66%） |
| 内存 | 15.9GB 总/4.7GB 可用；CPU i5-4210U |
| 网络 | 本机 192.168.5.10（WLAN2），网关 192.168.5.1；DNS 223.5.5.5/119.29.29.29、192.168.5.1 |
| 公网出口 | 152.175.1.195（经家用宽带，tracert 显示 CGNAT 100.64.0.1 跳 → 61.154.236.210 → 超时） |
| 代理 | FlClash 进程在跑，但无 TUN/TAP 适配器，私有路由段不走代理 |
| 会话持久性 | DSH 会话制；产物落盘于本机磁盘与 photowall/ 目录；本机重启不丢已提交文件 |

云厂商区域：本机为普通家用/办公 Windows（出口为住宅宽带），**目标机 172.31.12.10 的云厂商/区域无法从控制面探测**，列为待目标侧预检。

## P0.2 连通性与公网可达性

- 172.31.12.10 ∈ 172.16.0.0/12（RFC1918 私有），本身即内网地址。
- CloudShell → 172.31.12.10：**不可达**。
  - ping：失败/被拦。
  - TCP 探测：22 / 80 / 443 / 3000 / 8080 全部 `TcpTestSucceeded=False`。
  - tracert：1ms→192.168.5.1，2ms→192.168.1.1，4ms→100.64.0.1（CGNAT），4ms→61.154.236.210（运营商公网），第 5 跳起 `* * *` 全超时——流量根本没有进入可路由到 172.31/12 的路径。
  - ARP 表无 172.31.* 邻居。
- EIP / 域名 / 安全组 / 反代：**从控制面无法验证**（目标不可达），需目标侧预检或经跳板。
- 分支判定（初步）：控制面证据指向 **分支 B（仅内网可达）方向**；但按「内网可达≠上线」纪律，**最终 A/B 判定必须等目标侧预检**（目标机自身能否被公网入口触达、安全组/反代配置）。在取得目标侧证据前不得宣称任何分支达成。
- ICP 备案：**列为待人工确认**（若走分支 A 且面向中国大陆公网域名）。

## P0.3 Modern Web Guidance 装配验证 ✅

1. 安装：`npx -y modern-web-guidance@latest install --yes`（项目根执行）
   - 安装摘要：`.\.agents\skills\modern-web-guidance`（universal + symlink），并生成 `skills-lock.json`。
2. `AGENTS.md`（项目根）已声明：
   - 浏览器支持策略 **Baseline 2024**（仅用 Baseline since ≤ 2024-06 的特性，未达标按指南降级）；
   - MWG 检索-披露协议强制（search → retrieve → 依指南实现 → 披露表 → legacy-scan 自检）；
   - 团队硬约束（匿名限流/凭据即用即删/公网闸门）。
3. `.mwgrc`（项目根）已写入：`allowOriginTrials:false`、`allowVolatileFeatures:false`、`telemetry:false`。
4. 链路验证（证据）：
   - `search "light dismiss dialog"` → 返回 10 个 id：`light-dismiss-a-dialog`、`platform-controls-dismiss-dialog`、`dialog`、`html`、`animate-to-from-top-layer`、`navigation-drawer`、`declarative-dialog-popover-control`、`prevent-page-scroll-under-modal-dialog`、`content-first-noise-reduction`、`persistent-top-layer-ui`。
   - `retrieve "light-dismiss-a-dialog"` → 返回完整指南（`closedby="any"` + `showModal()`，并给出 closedby 不可用时的 JS 降级）。该指南标注 closedby 为「Limited availability（Chrome 134/Edge 134/Firefox 141，Safari 不支持）」——恰为 Baseline 2024 策略下必须带降级的典型场景，证明检索-披露协议可正常运转。

## P0.4 ssh 连通与认证方式验证

- `ssh -o BatchMode=yes -o ConnectTimeout=8 root@172.31.12.10` → `ssh: connect to host 172.31.12.10 port 22: Connection timed out`（exit 255）。
- 结论：**网络层不可达，认证方式（密码/密钥）无法从控制面演练**；未输入任何密码（遵守「密码仅交互输入」）。
- 残留检查：
  - 本任务未产生任何凭据文件；项目根仅有 `.mwgrc`、`AGENTS.md`、`skills-lock.json`（+ `.agents/`、`.claude/` skill 目录）。
  - 对 AGENTS.md/.mwgrc 做 password|passwd|secret|token= 扫描：零命中。
  - 未启动任何含凭据的进程；无 shell history 写入（全部命令经非交互 pwsh）。

## 待人工确认项（P0 未决）

1. **目标机接入路径**：CloudShell 无法直连 172.31.12.10（无路由）。需人工指定：跳板机/VPN、还是目标机主动拉取产物、还是人工中转。这决定 P4 部署通道。
2. **目标侧预检**：172.31.12.10 的 OS/Node/docker/磁盘/内存、EIP/域名/安全组/反代现状——最终 A/B 分支判定与公网方案的前提。
3. **公网暴露决策（分支 A）与 ICP 备案**：面向大陆公网域名需 ICP；闸门未确认前禁止任何暴露动作。
4. **ssh 认证方式**：目标机用密码（仅交互输入）还是密钥；待接入路径确定后演练。

## 初步判定与影响

- 分支：**暂记 B 方向（仅内网）**，待目标侧证据修正；final-report 必须显式写公网可达性结论。
- 部署通道：P4 的 CloudShell→目标机 scp/rsync 通道当前不存在，须先解决待确认项 1。
- P1（设计）不受阻：栈默认 Node 20 LTS + Fastify + better-sqlite3 + sharp + 原生前端 + Caddy + systemd 仍可先行设计，部署通道在 P4 前落实。
