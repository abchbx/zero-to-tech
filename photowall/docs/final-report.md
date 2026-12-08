# final-report.md — P4 部署（t7, R5）

> **当前仅内网可达，未满足『谁都可以用』。** 部署产物已全部交付并通过静态自查；**目标机上的实际执行未由控制面完成**——控制面（Win10）与目标机 172.31.12.10 无网络路由（TCP 22/3000/80 全部连接被拒，与 P0 预检 CloudShell 不可达证据一致），且产物尚未推送到公开仓库 zero-to-tech（该仓库当前仅有 4 个无关文件、1 个 commit）。按用户决策接入路径=目标机自行拉取，实际执行须在目标机（或可达跳板）侧进行。

## 1. 交付物（photowall/deploy/，9 个文件，LF 行尾）

| 文件 | 作用 |
|---|---|
| deploy.sh | 三模式部署：pull（主，--repo-url HTTPS 仓库直拉 / --artifact-url 产物直链+sha256）· local · push（备选，D10 主机密钥闸门+CloudShell 不可达快速失败）；releases/<ts>+current 符号链接；失败自动 rollback；幂等先备份再变更；分支 b 默认仅 127.0.0.1:3000，分支 a 须 --domain+交互短语 I-EXPOSE-PUBLIC |
| photowall.service | systemd 守护：Restart=always、开机自启、EnvironmentFile=/etc/photowall/env（PHOTOWALL_BIND=127.0.0.1 强制回环）、沙箱加固（ProtectSystem=strict、CapabilityBoundingSet= 空、ReadWritePaths 仅数据目录） |
| photowall.logrotate | /var/log/photowall 访问日志轮转（journald 主力日志由 systemd 自动轮转） |
| Caddyfile.internal | 分支 B（不装公网 Caddy） |
| Caddyfile.caddy | 分支 A 主方案（用户已定）：Caddy 接管 80/443、redir 308、ACME 自完成、安全头+CSP+HSTS、rate_limit 20/min、日志脱敏 |
| Caddyfile.nginx | 分支 A 备选共存（降级文档） |
| backup.sh | SQLite wal_checkpoint(TRUNCATE) 后打包，保留 14 天；cron 17 3 * * * |
| rollback.sh | --release 切换 current + 健康验证 |
| README.md | 用法/闸门/回滚/备份/待确认清单 |

## 2. 执行状态（诚实披露）

- **控制面预检（2026-12-08 12:58，Win10）**：`Test-NetConnection 172.31.12.10 -Port 22/3000/80` → TcpTestSucceeded=False×3；控制面无 bash/WSL，无法本地演练 bash 脚本；GitHub 仓库 https://github.com/abchbx/zero-to-tech 已确认**公开**（HTTPS 直拉零凭据），但**尚无 photowall/ 目录**。
- **结论**：deploy.sh 无法在控制面执行；目标机执行的前置条件 = ①队长把 photowall/ 推送到 zero-to-tech（推送内容范围先经用户确认，用用户交互凭据，禁入脚本/日志）；②在目标机（或可达跳板）运行下方一条命令。
- 分支 A（公网暴露）**未执行且未获闸门**：按用户决策 #3，P4 开始时队长二次确认 A/B 之前只做本机部署动作。

## 3. 目标机执行手册（分支 b，一条命令）

```bash
# 前置：产物已推送到公开仓库 zero-to-tech（根目录含 photowall/）
./deploy.sh --mode pull \
  --repo-url https://github.com/abchbx/zero-to-tech.git \
  --branch b
# 失败且提示 GitHub 受限时：控制面打包 tarball → 人工中转 → ./deploy.sh --mode local --artifacts-dir <DIR> --branch b
```

分支 A（仅在队长二次确认公网暴露且提供 --domain 后）：

```bash
./deploy.sh --mode pull --repo-url https://github.com/abchbx/zero-to-tech.git \
  --branch a --domain <域名>   # 交互输入 I-EXPOSE-PUBLIC 才继续；云安全组/防火墙为云控制台人工动作
```

## 4. 部署后验证命令（脱敏清单）

```bash
curl -s http://127.0.0.1:3000/healthz            # 期望 {"ok":true,...}
systemctl status photowall                        # active (running), enabled
ss -ltnp | grep -E '3000|80|443'                  # 分支 b 仅 127.0.0.1:3000；分支 a 另见 caddy 80/443
journalctl -u photowall -n 50                      # journald 主力日志（自动轮转）
ls /var/log/photowall/                            # 访问日志（logrotate 轮转）
ls /opt/photowall/releases/ ; readlink /opt/photowall/current
df -h /var/lib/photowall                          # 5GB 容量软上限观测
```

## 5. 回滚命令

```bash
/opt/photowall/deploy/rollback.sh                          # 切回上一 release + 健康验证
/opt/photowall/deploy/rollback.sh --release 20261208-101500
# 数据回退：/var/backups/photowall/<ts>/db.tar.gz + uploads.tar.gz（保留 14 天）
# 分支 a front=caddy 回 nginx：mv /etc/nginx/sites-enabled.bak/default /etc/nginx/sites-enabled/ && nginx -t && systemctl reload nginx
```

## 6. 凭据纪律（已落实）

- 密码仅 ssh/scp/sudo 原生交互提示，脚本不接触口令；口令不进命令行/env/日志/临时文件；
- pull 临时目录 trap EXIT 用完即删；/etc/photowall/env 仅运行参数（600 root:photowall），无任何凭据；
- push 到 GitHub 用用户交互凭据（队长执行，禁入脚本/日志）；控制面无 CloudShell 临时文件与凭据残留需清理（未产生）。

## 7. 公网暴露待办清单（分支 A，闸门未过）

1. 队长二次确认分支 A/B（用户决策 #3）；
2. 域名解析指向目标机 EIP；
3. ICP 备案确认（面向大陆公网）；
4. 云控制台安全组放行 80/443（人工动作，脚本不触碰）；
5. --domain + 交互短语 I-EXPOSE-PUBLIC 执行分支 a；
6. 证书由 Caddy ACME 自动申请（80 端口可达后自完成）；
7. 限流参数最终版确认（plan.md §6：10次/分/IP、50篇/天/IP、500篇/天全局、5GB）。
