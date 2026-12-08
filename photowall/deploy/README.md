# deploy/ — photowall 部署运维交付（R5）

交付物：[deploy.sh](deploy.sh) · [photowall.service](photowall.service) · [Caddyfile.internal](Caddyfile.internal)（分支 B）· [Caddyfile.caddy](Caddyfile.caddy)（分支 A 主方案，Caddy 接管）· [Caddyfile.nginx](Caddyfile.nginx)（分支 A 备选共存）· [backup.sh](backup.sh) · [rollback.sh](rollback.sh)

## 1. 接入路径（用户决策 2026-12-08 + P0 证据）

CloudShell **不可直连** 172.31.12.10（TCP 22/80/443/3000/8080 全拒，t1 证据），且目标机 ssh 主机密钥已变化（D10，须带外核对）。因此：

| 模式 | 命令 | 说明 |
|---|---|---|
| **pull·仓库（主路径）** | `./deploy.sh --mode pull --repo-url https://github.com/abchbx/zero-to-tech.git [--branch a|b]` | 产物推送到**公开仓库** zero-to-tech（用户已确认公开，HTTPS 直拉**无需任何凭据**）；SSH 形式（git@…）自动转 HTTPS |
| pull·产物包 | `./deploy.sh --mode pull --artifact-url <URL> [--sha256 <HASH>]` | 备选：产物发布到仓库/对象存储直链，下载→sha256 校验→解压→本地部署 |
| local | `./deploy.sh --mode local [--artifacts-dir <DIR>]` | 产物已在目标机（git clone / 人工解压） |
| push（备选） | `./deploy.sh --mode push --host <user@IP> [--jump <跳板>] --ssh-host-key-verified` | scp+tar 直推；**双重闸门**：CloudShell 不可达会快速失败，且未带外核对主机密钥前被 D10 闸门拦截 |

**国内网络提示**：目标机访问 GitHub 可能受限/超时。pull 失败时脚本给出明确错误与可选方案（改用 push / 人工中转后 `--mode local`），不静默卡死。

push 模式仅在后续接入跳板/VPN 且完成 ssh 主机密钥带外核对后可用。

## 2. 凭据纪律（硬约束）

- 密码**仅交互提示输入**（ssh/scp/sudo 原生提示），脚本不接触口令；
- 口令不进命令行、不进 env、不进日志、不落临时文件；
- pull 模式的下载临时目录 `trap EXIT` 用完即删；
- `/etc/photowall/env` 仅运行参数，600 root:photowall，无任何凭据。

## 3. 分支与公网闸门

- `--branch b`（默认）：仅内网。应用听 `0.0.0.0:3000`（**内网直连**，LAN 内任意机器可访问 `http://<目标机IP>:3000/`），**不装公网 Caddy、不动防火墙/安全组**。这是当前唯一可执行分支。
- `--branch a`：公网入口。须 `--domain`，并**交互输入确认短语 `I-EXPOSE-PUBLIC`** 才能继续；云安全组/防火墙放行属云控制台人工动作，本脚本不触碰。

### 分支 A 的两个子方案（前端共存，r1 补充报告 12-08）

目标机 `113.47.10.241:80` 已被 `nginx/1.24.0 (Ubuntu)` 占位页占用。**用户已定：Caddy 接管 :80**（停 nginx，反代 127.0.0.1:3000）：

| `--front` | 策略 | 动作 |
|---|---|---|
| `caddy`（用户已定，默认） | Caddy 接管 80/443 | 脚本停用 nginx 默认站点（移为 `.bak`，可回滚）并 reload nginx；ACME 由 Caddy 80 端口自完成 |
| `nginx`（备选） | Caddy 只占 443 TLS；nginx 保留 80 | 人工在 nginx 加 ACME 挑战转发（见 Caddyfile.nginx 头部注释）；HTTP→HTTPS 跳转由 nginx 侧做 |

## 4. 部署流程（pull 模式，分支 b）

```bash
# 0) 控制面侧（t6/t8 完成后）将 photowall/ 提交推送到公开仓库 zero-to-tech
#    （推送内容范围先经用户确认；push 到 GitHub 用用户交互凭据，禁入脚本/日志）
# 1) 目标机（Ubuntu/Debian，root 或有 sudo 的账号）：
./deploy.sh --mode pull \
  --repo-url https://github.com/abchbx/zero-to-tech.git \
  --branch b

#    或产物包直链形式（备选）：
# ./deploy.sh --mode pull \
#   --artifact-url https://<repo>/photowall-release.tar.gz \
#   --sha256 <发布时记录的 sha256> \
#   --branch b

# 2) 验证（本机）：
curl -s http://127.0.0.1:3000/healthz
systemctl status photowall
journalctl -u photowall -n 50
```

脚本幂等：先备份 db/uploads/配置 → 新 release 落 `/opt/photowall/releases/<ts>` → 切 `current` 符号链接 → 重启 → 健康检查；失败自动回滚到上一 release + 数据备份。

## 5. 回滚

```bash
./rollback.sh                # 切回上一个 release
./rollback.sh --release 20261208-101500
# 数据回退：/var/backups/photowall/<ts>/db.tar.gz + uploads.tar.gz
```

## 6. 备份

```bash
# cron: 17 3 * * * /opt/photowall/deploy/backup.sh
# SQLite 先 wal_checkpoint(TRUNCATE) 再打包，保留 14 天
```

## 7. systemd 守护

`photowall.service`：`Restart=always`、开机自启；`PHOTOWALL_BIND` 由脚本按分支写入（分支 b=`0.0.0.0` 内网直连 / 分支 a=`127.0.0.1` 仅 Caddy 反代可达）；systemd 沙箱加固（ProtectSystem=strict、CapabilityBoundingSet=、ReadWritePaths 仅数据目录）。

## 8. 待人工确认（引用 plan.md §10）

#1 接入路径（已定：目标机拉取仓库 zero-to-tech，公开仓库 HTTPS 直拉无需凭据）· #3 公网暴露（未确认前只跑分支 b）· #4 ssh 认证（已定：密码交互输入）· #5 Node 22 LTS（用户已确认 D11）· #6 限流参数。分支 a 的 `--front` 已定 caddy 接管。
