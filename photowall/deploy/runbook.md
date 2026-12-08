# runbook.md — 目标机执行手册（分支 b · 仅内网）

> 适用：目标机 172.31.12.10（Ubuntu/Debian），**root 账号**（脚本内 mkdir/useradd 不经 sudo 变量；非 root 须配置全量 NOPASSWD sudo）。
> 本次执行目标 = **分支 b（仅内网）**：应用监听 `0.0.0.0:3000`（内网直连），不装公网 Caddy、不动防火墙/安全组。
> 分支 A（公网暴露）闸门**不触发**：`--branch a` 需 `--domain` + 交互短语 `I-EXPOSE-PUBLIC`，本手册不涉及。

## 0. 前置检查（2 分钟）

```bash
# 0.1 确认身份与工具
whoami                       # 期望 root（或 sudo 免密可用）
command -v git curl tar      # 期望三个都有输出
node -v 2>/dev/null || echo "无 Node"   # 有则期望 v22.x（脚本会自动补装 22 LTS）
```

```bash
# 0.2 确认能访问公开仓库（国内网络可能受限——现在就试，别等部署到一半才发现）
git ls-remote https://github.com/abchbx/zero-to-tech.git HEAD
# 期望：输出一行 40 位 commit hash，如：
# 25e2a6b...refs/heads/master（v2 修复版；旧示例 ecea4b2 为 v1 产物）
# 若超时/被墙：跳到 §6 失败处理，改走「人工中转」路径，不要硬等。
```

## 1. 拉取并部署（一条命令）

```bash
git clone https://github.com/abchbx/zero-to-tech.git
cd zero-to-tech/photowall/deploy
./deploy.sh --mode pull \
  --repo-url https://github.com/abchbx/zero-to-tech.git \
  --branch b
```

**脚本会依次做的事**（供对照日志）：

| 阶段 | 期望日志（节选） | 说明 |
|---|---|---|
| 拉取 | `[deploy] 拉取 git 仓库（HTTPS，公开仓库无凭据）` → `产物就绪: /tmp/photowall-pull.*/repo/photowall` | clone 到临时目录，trap EXIT 用完即删 |
| Node | `Node 22 满足计划` 或 `未找到可用 Node…尝试安装 Node 22 LTS` | 无 Node 时自动装 22 LTS（需 apt 与 nodesource 网络） |
| 备份 | `备份 db -> /var/backups/photowall/<ts>/db.tar.gz` | 幂等：先备份再变更 |
| 代码 | `代码 release: /opt/photowall/releases/<ts>` + `current -> …` | releases/<ts> + current 符号链接 |
| 配置 | `Caddyfile 安装: /etc/photowall/Caddyfile（分支 b）` | 分支 b 用 Caddyfile.internal，不装公网 Caddy |
| 服务 | `systemd unit 安装` `logrotate 安装` `服务已重启` | 开机自启 + 日志轮转 |
| 健康 | `健康检查通过: http://127.0.0.1:3000/healthz` | 失败则自动 rollback 并 die |

**成功结尾**（看到这两行即完成）：

```
[deploy] 部署成功：分支 b，应用监听 0.0.0.0:3000（内网直连）
[deploy] 分支 b：仅内网可达；公网暴露待人工确认（plan.md §8/§10 #3）
```

### 1.5 v1 部署失败后重跑（已修复，直接重跑 §1）

v1 部署在 14:06 死于 Node 安装阶段（root 模式下 nodesource 引导命令报 `-E` 参数错误）。该问题已由队长修复并推送到 GitHub（master `25e2a6b`），**无需任何手工清理，直接重跑 §1 一条命令即可**：

- 脚本幂等：先备份（`/var/backups/photowall/<ts>/`）再变更；上次失败未切 `current`，重跑只会新增一个 release；
- 若上次失败前已建了 `/opt/photowall/releases/<旧ts>` 目录，无害（`rm -rf` 后重建）；
- 上次失败留下的 `/etc/photowall/env`、unit 等半成品会被本次完整覆盖；
- 验证重跑成功：§2.1 healthz 200 + §2.2 active (running)。

> 重跑前可选体检：`node -v`（若 v1 装了一半的 Node 残留导致 `node -v` 异常，先 `apt-get purge nodejs` 再重跑，脚本会干净重装 22 LTS）。

## 2. 部署后验证（期望输出逐条对照）

```bash
# 2.1 健康检查（期望 200 + JSON）
curl -s http://127.0.0.1:3000/healthz
# 期望：{"ok":true,...}

# 2.2 服务状态（期望 active (running) 且 enabled）
systemctl status photowall --no-pager
# 期望：Active: active (running) ...  Loaded: ... enabled

# 2.3 监听端口（期望仅 3000，且为 0.0.0.0:3000 —— 分支 b 内网直连）
ss -ltnp | grep 3000
# 期望：LISTEN 0 511 0.0.0.0:3000 ... users:(("node",...))
# 注意：分支 b 下本机 127.0.0.1:3000 与 0.0.0.0:3000 等价（0.0.0.0 含回环）

# 2.4 开机自启确认
systemctl is-enabled photowall        # 期望：enabled

# 2.5 日志
journalctl -u photowall -n 20 --no-pager   # 期望：启动日志，无报错
ls /var/log/photowall/                 # 访问日志目录存在

# 2.6 release 结构
ls /opt/photowall/releases/ ; readlink /opt/photowall/current
# 期望：至少一个 <ts> 目录，current -> /opt/photowall/releases/<ts>
```

## 3. 内网冒烟（浏览器，分支 b 的验收动作）

1. 同一内网任意机器浏览器打开：`http://172.31.12.10:3000/`
2. 期望：投稿墙页面加载，标题/文案正常，无控制台报错。
3. 上传一张小图（<2MB）+ 一段文字 → 期望：提交成功，列表顶部立即出现新投稿（图片缩略 + 文字）。
4. 断网/刷新 → 期望：列表从服务端重新加载，数据仍在（已持久化）。

> 若浏览器打不开而 `curl 127.0.0.1:3000` 正常：检查目标机是否只允许回环（`ss` 里应是 `0.0.0.0:3000`）以及本机防火墙是否拦了 3000（`ufw status`，分支 b 不动安全组，但主机 ufw 如启用需人工放行内网段）。

## 4. 每日备份（一次性配置）

```bash
# 脚本已装 logrotate；补 cron（每天 03:17 备份，保留 14 天）：
sudo cp /opt/photowall/deploy/backup.sh /usr/local/bin/photowall-backup
sudo chmod 755 /usr/local/bin/photowall-backup
sudo crontab -l 2>/dev/null | grep -q photowall-backup || \
  (sudo crontab -l 2>/dev/null; echo '17 3 * * * /usr/local/bin/photowall-backup') | sudo crontab -
# 验证：sudo /usr/local/bin/photowall-backup && ls /var/backups/photowall/
```

## 5. 失败回滚

```bash
# 5.1 部署失败时脚本已自动回滚（切回上一 release + 恢复数据备份），并 die。
#     手动复核：
systemctl status photowall --no-pager
curl -s http://127.0.0.1:3000/healthz        # 期望仍 200（回滚后服务可用）

# 5.2 主动回滚到指定 release：
/opt/photowall/deploy/rollback.sh                          # 切回上一 release + 健康验证
/opt/photowall/deploy/rollback.sh --release 20261208-101500 # 指定历史 release

# 5.3 数据回退（db + uploads，14 天保留）：
ls /var/backups/photowall/<ts>/          # db.tar.gz + uploads.tar.gz
#   db: tar -C /var/lib/photowall -xzf <ts>/db.tar.gz
#   uploads: tar -C /var/lib/photowall -xzf <ts>/uploads.tar.gz

# 5.4 彻底重来：重跑 §1 即可（幂等：先备份再变更）。
```

## 6. 失败处理分支

| 现象 | 处理 |
|---|---|
| `git ls-remote` 超时/被墙（GitHub 国内受限） | ① 控制面下载产物 tarball → 人工转到目标机 → `./deploy.sh --mode local --artifacts-dir <解压目录> --branch b`；② 或接入跳板/VPN 后走 `--mode push`（须先带外核对 ssh 主机密钥，D10 闸门） |
| root 模式 nodesource 报 `-E` 参数错误（v1 旧版脚本） | 已修复（master `25e2a6b`）：`git pull`/`重新 clone` 拉到新版 deploy.sh 后直接重跑 §1，无需手工清理 |
| Node 22 装不上（nodesource 不可达） | 人工装 Node 22 LTS（nodesource 或 nvm），重跑 §1（`--skip-node-install`） |
| `npm install` 编译原生模块失败（better-sqlite3） | `apt-get install -y build-essential python3` 后重跑 §1（幂等；多数情况有预编译二进制，仅源码编译时才需要） |
| 健康检查失败已自动回滚 | 看 `journalctl -u photowall -n 50` 定位；常见：端口占用（`ss -ltnp \| grep 3000`，`kill <pid>` 后重跑）、数据目录权限（`ls -ld /var/lib/photowall`） |
| 非 root 执行报 mkdir 权限拒绝 | 切 root；脚本内 mkdir/useradd 不经 sudo 变量，非 root 需全量 NOPASSWD sudo |
| 分支 a 误触发 | 不会：本手册只用 `--branch b`；`--branch a` 无 `--domain` 会直接 die |

## 7. 凭据纪律（执行时须知）

- 全程**无口令输入**：pull 模式零凭据（公开仓库）；sudo 提权若需密码由系统原生提示，脚本不接触；
- `/etc/photowall/env` 仅运行参数（600 root:photowall），无任何凭据；
- 临时目录 trap EXIT 用完即删。
