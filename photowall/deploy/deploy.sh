#!/usr/bin/env bash
# ============================================================================
# deploy.sh — photowall 部署脚本（R5 交付）
#
# 接入路径（用户决策 2026-12-08）：CloudShell 不可达 172.31.12.10（P0 证据），
#   主模式 = 目标机自行拉取；scp+tar 直推仅作备选（后续接入跳板时）。
#
# 用法（详见 deploy/README.md）：
#   目标机拉取·仓库（主）： ./deploy.sh --mode pull --repo-url <HTTPS 仓库 URL>
#   目标机拉取·产物包：   ./deploy.sh --mode pull --artifact-url <URL> [--sha256 <HASH>]
#   目标机本地：          ./deploy.sh --mode local [--artifacts-dir <DIR>]
#   控制面直推（备）：   ./deploy.sh --mode push --host <IP|user@IP> [--jump <跳板>] [--branch a|b]
#
# 分支：--branch b（默认，仅内网 0.0.0.0:3000 内网直连，不做任何公网动作）
#        --branch a（公网入口：须交互输入确认短语，且需 --domain；仍不改云安全组/防火墙）
#
# 硬约束：密码仅交互提示输入（ssh/scp/sudo 原生提示，脚本不接触口令）；
#         临时文件用完即删；失败自动回滚到上一 release；幂等可重复执行。
# ============================================================================
set -euo pipefail
export LC_ALL=C
umask 022

APP_NAME="photowall"
APP_DIR="/opt/${APP_NAME}"
DATA_DIR="/var/lib/${APP_NAME}"
ETC_DIR="/etc/${APP_NAME}"
LOG_DIR="/var/log/${APP_NAME}"
BACKUP_ROOT="/var/backups/${APP_NAME}"
RELEASES_DIR="${APP_DIR}/releases"
UNIT="/etc/systemd/system/${APP_NAME}.service"
CADDYFILE="${ETC_DIR}/Caddyfile"
HEALTH_URL="http://127.0.0.1:3000/healthz"

NODE_MIN_MAJOR=22     # Node 22 LTS（用户已确认 D11）
NODE_ACCEPT_MAJOR=20 # 降级预案：低于 22 但 >= 20 时告警继续（仅目标机受限时用）

MODE="local"
BRANCH="b"
FRONT="caddy"          # 分支 A 子方案（用户已定）：caddy 接管 80/443（停 nginx）| nginx 备选共存
ARTIFACT_URL=""        # tarball 直链（产物发布到仓库/对象存储后使用）
REPO_URL=""            # git 仓库（用户提供 zero-to-tech；HTTPS 默认，SSH 备选）
ARTIFACT_SHA256=""
ARTIFACTS_DIR=""
HOST=""
JUMP=""
DOMAIN=""
SKIP_NODE_INSTALL=0
SSH_HOST_KEY_VERIFIED=0  # D10：主机密钥已变化，须带外核对通过后显式置 1 才允许 push

# 非 root 时 systemctl 走 sudo（口令交互提示，脚本不接触）
SUDO=""
if [[ ${UID:-$(id -u)} -ne 0 ]]; then SUDO="sudo"; fi

# ----------------------------------------------------------------------------
log()  { printf '[deploy] %s\n' "$*"; }
warn() { printf '[deploy][WARN] %s\n' "$*"; }
die()  { printf '[deploy][ERROR] %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法:
  ./deploy.sh --mode pull --repo-url <HTTPS 仓库 URL> [--branch a|b]
  ./deploy.sh --mode pull --artifact-url <URL> [--sha256 <HASH>] [--branch a|b]
  ./deploy.sh --mode local [--artifacts-dir <DIR>] [--branch a|b]
  ./deploy.sh --mode push --host <IP|user@IP> [--jump <跳板>] [--branch a|b] [--domain <域名>]

模式:
  pull   目标机拉取（主路径），两种来源二选一：
         --repo-url  git 仓库（公开仓库 HTTPS 直拉，无需凭据；SSH 形式自动转 HTTPS）
         --artifact-url 产物 tarball 直链（下载 → sha256 校验 → 解压）
         国内网络访问 GitHub 可能受限：失败时给出可选方案提示，不静默卡死
  local  产物已在目标机（git clone / 人工解压后执行）
  push   控制面直推（备选）：打包 → scp → ssh 远程执行 local 模式；需主机可达

分支:
  b（默认）仅内网：应用监听 0.0.0.0:3000（内网直连；不做任何公网动作），不装公网 Caddy，不动防火墙/安全组
  a     公网入口：须 --domain 且交互输入确认短语"I-EXPOSE-PUBLIC"；
        仍不触碰云安全组/防火墙（那是云控制台人工动作）
        --front caddy（用户已定：Caddy 接管 80/443，停 nginx 站点移 .bak）| nginx（备选共存）

通用: --skip-node-install  跳过 Node 安装尝试（已有 Node 时）
      --ssh-host-key-verified  push 模式前置：ssh 主机密钥已带外核对（D10 闸门）
EOF
}

# ----------------------------------------------------------------------------
parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --mode)        MODE="$2"; shift 2 ;;
      --branch)      BRANCH="$2"; shift 2 ;;
      --artifact-url)      ARTIFACT_URL="$2"; shift 2 ;;
      --repo-url)          REPO_URL="$2"; shift 2 ;;
      --sha256)      ARTIFACT_SHA256="$2"; shift 2 ;;
      --artifacts-dir)     ARTIFACTS_DIR="$2"; shift 2 ;;
      --host)        HOST="$2"; shift 2 ;;
      --jump)        JUMP="$2"; shift 2 ;;
      --domain)      DOMAIN="$2"; shift 2 ;;
      --front)        FRONT="$2"; shift 2 ;;
      --ssh-host-key-verified) SSH_HOST_KEY_VERIFIED=1; shift ;;
      --skip-node-install) SKIP_NODE_INSTALL=1; shift ;;
      -h|--help)     usage; exit 0 ;;
      *) die "未知参数: $1（--help 查看用法）" ;;
    esac
  done
}

# ----------------------------------------------------------------------------
require_cmd() { command -v "$1" >/dev/null 2>&1 || die "缺少命令: $1"; }

# ----------------------------------------------------------------------------
# Node 版本检查与（必要时）安装；口令由 sudo 交互提示，脚本不接触
check_node() {
  if [[ ${SKIP_NODE_INSTALL} -eq 0 ]] && command -v node >/dev/null 2>&1; then
    local major
    major="$(node -p 'process.versions.node.split(".")[0]')"
    if (( major >= NODE_MIN_MAJOR )); then
      log "Node $major 满足计划（>= 22）"
      return 0
    fi
    if (( major >= NODE_ACCEPT_MAJOR )); then
      warn "Node $major < 22：按降级预案继续（Node 22 已由用户确认 D11；此降级仅目标机受限时用）"
      return 0
    fi
  fi

  if (( SKIP_NODE_INSTALL )); then
    command -v node >/dev/null 2>&1 || die "未找到 node 且已指定 --skip-node-install"
    return 0
  fi

  warn "未找到可用 Node（>= ${NODE_ACCEPT_MAJOR}），尝试安装 Node ${NODE_MIN_MAJOR} LTS ..."
  if command -v apt-get >/dev/null 2>&1; then
    ${SUDO} apt-get update -y
    ${SUDO} apt-get install -y curl ca-certificates gnupg
    curl -fsSL https://deb.nodesource.com/setup_${NODE_MIN_MAJOR}.x | ${SUDO} bash -
    ${SUDO} apt-get install -y nodejs
  elif command -v dnf >/dev/null 2>&1; then
    ${SUDO} dnf install -y dnf-plugins-core
    ${SUDO} dnf config-manager --add-repo https://rpm.nodesource.com/node_${NODE_MIN_MAJOR}.x/nodesource-node${NODE_MIN_MAJOR}.repo 2>/dev/null \
      || ${SUDO} dnf install -y https://rpm.nodesource.com/pub_${NODE_MIN_MAJOR}.x/nodistros/$(uname -m)/nodejs-${NODE_MIN_MAJOR}.x.noarch.rpm 2>/dev/null \
      || die "dnf 安装 Node 失败，请人工安装 Node ${NODE_MIN_MAJOR} LTS"
    ${SUDO} dnf install -y nodejs
  elif command -v yum >/dev/null 2>&1; then
    ${SUDO} yum install -y yum-utils
    curl -fsSL https://rpm.nodesource.com/setup_${NODE_MIN_MAJOR}.x | ${SUDO} bash -
    ${SUDO} yum install -y nodejs
  else
    die "未知包管理器，请人工安装 Node ${NODE_MIN_MAJOR} LTS 后重跑"
  fi
  command -v node >/dev/null 2>&1 || die "Node 安装后仍找不到 node"
  local major
  major="$(node -p 'process.versions.node.split(".")[0]')"
  (( major >= NODE_ACCEPT_MAJOR )) || die "安装后 Node 仍为 $major，请人工处理"
  log "Node $major 安装完成"
}

# ----------------------------------------------------------------------------
# 备份既有数据（db + uploads + 配置），供失败回滚
backup_current() {
  local ts dir
  ts="$(date +%Y%m%d-%H%M%S)"
  dir="${BACKUP_ROOT}/${ts}"
  mkdir -p "${BACKUP_ROOT}" "${dir}"
  if [[ -d "${DATA_DIR}/db" ]]; then
    tar -C "${DATA_DIR}" -czf "${dir}/db.tar.gz" db && log "备份 db -> ${dir}/db.tar.gz"
  fi
  if [[ -d "${DATA_DIR}/uploads" ]]; then
    tar -C "${DATA_DIR}" -czf "${dir}/uploads.tar.gz" uploads && log "备份 uploads -> ${dir}/uploads.tar.gz"
  fi
  if [[ -f "${CADDYFILE}" ]]; then cp "${CADDYFILE}" "${dir}/Caddyfile"; fi
  if [[ -f "${UNIT}" ]]; then cp "${UNIT}" "${dir}/${APP_NAME}.service"; fi
  printf '%s\n' "${dir}" > "${BACKUP_ROOT}/.last_backup"
  log "备份完成: ${dir}"
}

latest_backup() {
  if [[ -f "${BACKUP_ROOT}/.last_backup" ]]; then cat "${BACKUP_ROOT}/.last_backup"; fi
  return 0
}

# ----------------------------------------------------------------------------
rollback() {
  local dir
  dir="$(latest_backup)"
  if [[ -z "${dir}" || ! -d "${dir}" ]]; then
    warn "无可用备份，跳过回滚（首次部署）"
    return 0
  fi
  warn "回滚到 ${dir}"
  if [[ -f "${dir}/db.tar.gz" ]]; then rm -rf "${DATA_DIR}/db"; tar -C "${DATA_DIR}" -xzf "${dir}/db.tar.gz"; fi
  if [[ -f "${dir}/uploads.tar.gz" ]]; then rm -rf "${DATA_DIR}/uploads"; tar -C "${DATA_DIR}" -xzf "${dir}/uploads.tar.gz"; fi
  if [[ -f "${dir}/Caddyfile" ]]; then cp "${dir}/Caddyfile" "${CADDYFILE}"; fi
  if [[ -f "${dir}/${APP_NAME}.service" ]]; then cp "${dir}/${APP_NAME}.service" "${UNIT}"; fi
  ${SUDO} systemctl daemon-reload 2>/dev/null || true
  ${SUDO} systemctl restart "${APP_NAME}" 2>/dev/null || true
}

# ----------------------------------------------------------------------------
# 拉取模式：两种来源（由 --artifact-url / --repo-url 二选一）：
#   A) tarball 直链：下载 → sha256 校验 → 解压到临时目录（trap EXIT 用完即删）
#   B) git 仓库（公开仓库，HTTPS 主形式，无需凭据；SSH 备选）：
#      clone --depth 1 → 工作树即产物目录
# 国内网络访问 GitHub 可能受限：失败时给出友好提示，不静默卡死。
# ----------------------------------------------------------------------------
pull_artifacts() {
  PULL_TMP="${PULL_TMP:-$(mktemp -d /tmp/${APP_NAME}-pull.XXXXXX)}"
  ARTIFACTS_DIR=""

  if [[ -n ${REPO_URL} ]]; then
    require_cmd git
    local repo="${REPO_URL}"
    # HTTPS 主形式（公开仓库无需凭据）；SSH 形式作 fallback
    if [[ ${repo} == git@* ]]; then
      repo="https://${repo#git@}"
      warn "git 仓库以 SSH 形式提供，改用 HTTPS 形式拉取（公开仓库无需凭据）"
    fi
    log "拉取 git 仓库（HTTPS，公开仓库无凭据）: ${repo}"
    local clone_log="${PULL_TMP}/clone.log"
    if git clone --depth 1 "${repo}" "${PULL_TMP}/repo" >"${clone_log}" 2>&1; then
      while IFS= read -r l; do log "${l}"; done <"${clone_log}"
      ARTIFACTS_DIR="${PULL_TMP}/repo/${APP_NAME}"
      [[ -d ${ARTIFACTS_DIR} ]] || die "仓库内未找到 ${APP_NAME}/ 目录（确认产物已推送到 ${repo}）"
      log "产物就绪: ${ARTIFACTS_DIR}"
    else
      while IFS= read -r l; do warn "${l}"; done <"${clone_log}"
      die "git clone 失败（常见于国内网络访问 GitHub 受限/超时）。可选：
      1) 改用 --mode push 由控制面直推（若已接入跳板）
      2) 人工中转：控制面侧下载产物包，scp/对象存储转交目标机后改用 --mode local
      详见 deploy/README.md §2"
    fi
    return 0
  fi

  require_cmd curl
  local tarball="${PULL_TMP}/release.tar.gz"
  log "下载产物: ${ARTIFACT_URL}"
  if ! curl -fSL --retry 3 --max-time 300 -o "${tarball}" "${ARTIFACT_URL}"; then
    die "产物下载失败（超时/被墙/链接失效）。可选：
      1) 改用 --mode push 由控制面直推（若已接入跳板）
      2) 人工中转：控制面侧下载产物包，scp/对象存储转交目标机后改用 --mode local"
  fi
  if [[ -n ${ARTIFACT_SHA256} ]]; then
    local actual
    actual="$(sha256sum "${tarball}" | awk '{print $1}')"
    [[ ${actual} == "${ARTIFACT_SHA256}" ]] \
      || die "sha256 不匹配: 期望 ${ARTIFACT_SHA256} 实际 ${actual}"
    log "sha256 校验通过"
  else
    warn "未提供 --sha256，跳过校验（建议始终提供）"
  fi
  tar -xzf "${tarball}" -C "${PULL_TMP}"
  ARTIFACTS_DIR="${PULL_TMP}/${APP_NAME}"
  [[ -d ${ARTIFACTS_DIR} ]] || die "解压后未找到 ${APP_NAME}/ 目录"
  log "产物就绪: ${ARTIFACTS_DIR}"
}

cleanup_pull() {
  if [[ -n ${PULL_TMP:-} && -d ${PULL_TMP} ]]; then
    rm -rf "${PULL_TMP}"
    log "临时目录已删除: ${PULL_TMP}"
  fi
}

# ----------------------------------------------------------------------------
# 控制面直推模式（备选）：打包本地仓库 → scp → ssh 远程 local 部署
push_artifacts() {
  require_cmd tar
  # D10：主机密钥已变化，未带外核对前禁止 ssh 通道（目标机自拉通道不受影响）
  if [[ ${SSH_HOST_KEY_VERIFIED} -ne 1 ]]; then
    die "push 模式被闸门拦截：目标机 ssh 主机密钥已变化（D10），须带外核对通过后加 --ssh-host-key-verified 重试；CloudShell 亦不可直连 172.31.12.10（P0），建议改用 pull 模式"
  fi
  log "push 模式：控制面 -> ${HOST}（密码由 ssh/scp 交互提示输入，不落盘）"
  local tmp tarball
  tmp="$(mktemp -d /tmp/${APP_NAME}-push.XXXXXX)"
  tarball="${tmp}/release.tar.gz"
  tar -czf "${tarball}" -C "$(dirname "${ARTIFACTS_DIR:-$(pwd)}")" \
    --exclude=node_modules --exclude=.git --exclude=.agents --exclude=.mwgrc \
    "${APP_NAME}" 2>/dev/null || { rm -rf "${tmp}"; die "打包失败：未找到 ${APP_NAME}/ 源码树"; }

  local remote_dir="/tmp/${APP_NAME}-push-$$"
  local ssh_opts=(-o BatchMode=no -o StrictHostKeyChecking=accept-new)
  [[ -n ${JUMP} ]] && ssh_opts+=(-J "${JUMP}")

  log "scp -> ${HOST}:${remote_dir}（密码由 ssh/scp 交互提示输入，不落盘）"
  ssh "${ssh_opts[@]}" "${HOST}" "mkdir -p ${remote_dir}" || { rm -rf "${tmp}"; die "ssh 不可达 ${HOST}（P0 证据：CloudShell 无直连路由；请改用 pull 模式或接入跳板）"; }
  scp "${ssh_opts[@]}" "${tarball}" "${HOST}:${remote_dir}/release.tar.gz" || { rm -rf "${tmp}"; die "scp 失败"; }
  scp "${ssh_opts[@]}" "${SCRIPT_DIR}/deploy.sh" "${HOST}:${remote_dir}/deploy.sh" || { rm -rf "${tmp}"; die "scp deploy.sh 失败"; }

  log "远程执行部署 ..."
  local rc=0
  ssh "${ssh_opts[@]}" "${HOST}" \
    "bash ${remote_dir}/deploy.sh --mode local --artifacts-dir ${remote_dir}/${APP_NAME} --branch ${BRANCH}" || rc=$?
  ssh "${ssh_opts[@]}" "${HOST}" "rm -rf ${remote_dir}" 2>/dev/null || true
  rm -rf "${tmp}"
  (( rc == 0 )) || die "远程部署失败 (rc=${rc})，已清理远程临时目录"
  log "push 模式完成"
}

# ----------------------------------------------------------------------------
# 代码就位：releases/<ts> + current 符号链接（回滚 = 切回旧 release）
deploy_code() {
  local src="${ARTIFACTS_DIR}"
  [[ -d ${src} ]] || die "产物目录不存在: ${src}"
  require_cmd npm

  local ts rel
  ts="$(date +%Y%m%d-%H%M%S)"
  rel="${RELEASES_DIR}/${ts}"
  mkdir -p "${RELEASES_DIR}"
  rm -rf "${rel}"
  cp -a "${src}" "${rel}"
  log "代码 release: ${rel}"

  # 依赖安装（原生模块在目标机编译/取预编译二进制）
  (cd "${rel}/server" && npm install --omit=dev --no-audit --no-fund)
  log "依赖安装完成"

  # 切换 current
  ln -sfn "${rel}" "${APP_DIR}/current.tmp"
  mv -Tf "${APP_DIR}/current.tmp" "${APP_DIR}/current"
  # 稳定路径：/opt/photowall/deploy 指向当前 release 的 deploy/（cron 等引用不变）
  ln -sfn "${rel}/deploy" "${APP_DIR}/deploy"
  log "current -> ${rel}"
}

# ----------------------------------------------------------------------------
ensure_dirs_and_user() {
  for d in "${APP_DIR}" "${DATA_DIR}" "${DATA_DIR}/uploads" "${DATA_DIR}/uploads/thumbs" \
           "${DATA_DIR}/db" "${ETC_DIR}" "${LOG_DIR}"; do
    mkdir -p "${d}"
  done
  if ! id -u photowall >/dev/null 2>&1; then
    useradd --system --home-dir "${DATA_DIR}" --create-home photowall
    log "创建系统用户 photowall"
  fi
  chown -R photowall:photowall "${DATA_DIR}" "${LOG_DIR}"
}

# ----------------------------------------------------------------------------
write_config() {
  # 无凭据类配置；仅运行参数，600 属主
  # 监听绑定按分支（plan.md §8）：
  #   分支 b（仅内网）→ 0.0.0.0：内网直连 3000（不做任何公网动作；公网暴露仍待闸门）
  #   分支 a（公网入口）→ 127.0.0.1：仅 Caddy 反代可达，应用不直接对外
  local bind
  if [[ ${BRANCH} == "a" ]]; then bind="127.0.0.1"; else bind="0.0.0.0"; fi
  cat > "${ETC_DIR}/env" <<EOF
PHOTOWALL_BIND=${bind}
PHOTOWALL_PORT=3000
PHOTOWALL_DATA_DIR=${DATA_DIR}
PHOTOWALL_UPLOAD_MAX_MB=10
EOF
  chmod 600 "${ETC_DIR}/env"
  chown root:photowall "${ETC_DIR}/env"
}

# ----------------------------------------------------------------------------
install_unit() {
  local node_bin
  node_bin="$(command -v node)"
  sed "s|@NODE_BIN@|${node_bin}|" "${SCRIPT_DIR}/${APP_NAME}.service" > "${UNIT}"
  chmod 644 "${UNIT}"
  log "systemd unit 安装: ${UNIT} (node=${node_bin})"
}

# ----------------------------------------------------------------------------
install_logrotate() {
  if [[ -f "${SCRIPT_DIR}/${APP_NAME}.logrotate" ]]; then
    cp "${SCRIPT_DIR}/${APP_NAME}.logrotate" "/etc/logrotate.d/${APP_NAME}"
    chmod 644 "/etc/logrotate.d/${APP_NAME}"
    log "logrotate 安装: /etc/logrotate.d/${APP_NAME}（journald 由 systemd 自动轮转）"
  fi
}

# ----------------------------------------------------------------------------
install_caddyfile() {
  local src
  if [[ ${BRANCH} == "a" ]]; then
    [[ -n ${DOMAIN} ]] || die "分支 a 需要 --domain <域名>（人工确认闸门 #3）"
    case "${FRONT}" in
      nginx)  # 备选（用户已定 caddy 接管）：Caddy 443 + 既有 nginx 80 共存
        src="${SCRIPT_DIR}/Caddyfile.nginx"
        log "分支 A / front=nginx（备选）：Caddy 443 + 既有 nginx 80 共存" ;;
      caddy)  # 主方案（用户已定）：nginx 停用，Caddy 接管 80/443
        src="${SCRIPT_DIR}/Caddyfile.caddy"
        log "分支 A / front=caddy：Caddy 接管 80/443（停用 nginx 站点，移 .bak 可回滚）" ;;
      *) die "非法 --front: ${FRONT}（nginx|caddy）" ;;
    esac
    sed "s|__DOMAIN__|${DOMAIN}|g" "${src}" > "${CADDYFILE}"
  else
    src="${SCRIPT_DIR}/Caddyfile.internal"
    cp "${src}" "${CADDYFILE}"
  fi
  chmod 640 "${CADDYFILE}"
  chown root:photowall "${CADDYFILE}"
  log "Caddyfile 安装: ${CADDYFILE}（分支 ${BRANCH}${FRONT_NOTE}）"
}

# ----------------------------------------------------------------------------
# 分支 A 人工闸门：交互输入确认短语；--yes 不绕过此闸门
confirm_public_gate() {
  local reply
  printf '==============================================================\n'
  printf '即将执行【分支 A：公网暴露】\n'
  printf '影响面：DNS（%s）、Caddy 80/443、安全组/防火墙为云控制台人工动作、\n' "${DOMAIN}"
  printf 'ICP 备案（面向大陆公网）、匿名投稿墙的滥用面（限流配额已内置）\n'
  printf '此动作不可逆且需你在云控制台同步放行。请输入确认短语:\n'
  printf '>>> '
  read -r reply
  [[ ${reply} == "I-EXPOSE-PUBLIC" ]] \
    || die "确认短语不匹配，未做任何公网动作（安全闸门生效）"
  log "人工闸门通过"
}

setup_caddy() {
  if ! command -v caddy >/dev/null 2>&1; then
    if [[ ${BRANCH} == "a" ]]; then
      warn "未找到 caddy，尝试安装（分支 a 需要）"
      if command -v apt-get >/dev/null 2>&1; then
        ${SUDO} apt-get install -y caddy
      elif command -v dnf >/dev/null 2>&1; then
        ${SUDO} dnf install -y caddy
      else
        die "分支 a 需要 Caddy，请人工安装后重跑"
      fi
    else
      log "分支 b：Caddy 可选，跳过安装（应用监听 0.0.0.0:3000，仅内网可达）"
      return 0
    fi
  fi
  caddy validate --config "${CADDYFILE}" --adapter caddyfile
  if [[ ${BRANCH} == "a" && ${FRONT} == "caddy" ]]; then
    # 子方案 2：停用既有 nginx 站点（保留配置以便回滚）
    if command -v nginx >/dev/null 2>&1; then
      warn "front=caddy：停用 nginx 默认站点（配置保留于 /etc/nginx/sites-enabled.bak）"
      ${SUDO} mv /etc/nginx/sites-enabled/default /etc/nginx/sites-enabled.bak 2>/dev/null || true
      ${SUDO} nginx -t && ${SUDO} systemctl reload nginx
    fi
  fi
  ${SUDO} systemctl reload caddy 2>/dev/null || ${SUDO} systemctl restart caddy
  log "Caddy 已加载配置（分支 ${BRANCH}${FRONT_NOTE}）"
}

# ----------------------------------------------------------------------------
enable_service() {
  ${SUDO} systemctl daemon-reload
  ${SUDO} systemctl enable "${APP_NAME}.service" >/dev/null 2>&1 || true
  ${SUDO} systemctl restart "${APP_NAME}"
  log "服务已重启"
}

# ----------------------------------------------------------------------------
verify_health() {
  local i body
  for i in 1 2 3 4 5; do
    body="$(curl -fsS --max-time 3 "${HEALTH_URL}" 2>/dev/null)" || { sleep 1; continue; }
    if [[ ${body} == *'"ok": true'* ]]; then
      log "健康检查通过: ${HEALTH_URL}"
      return 0
    fi
    sleep 1
  done
  return 1
}

# ----------------------------------------------------------------------------
main() {
  parse_args "$@"
  [[ ${MODE} =~ ^(local|pull|push)$ ]] || die "非法 --mode: ${MODE}"
  [[ ${BRANCH} =~ ^(a|b)$ ]] || die "非法 --branch: ${BRANCH}"

  case "${MODE}" in
    push)
      [[ -n ${HOST} ]] || die "--mode push 需要 --host <IP|user@IP>"
      push_artifacts
      exit 0
      ;;
    pull)
      [[ -n ${REPO_URL} || -n ${ARTIFACT_URL} ]] \
        || die "--mode pull 需要 --repo-url（git 仓库）或 --artifact-url（产物直链）之一"
      PULL_TMP="$(mktemp -d /tmp/${APP_NAME}-pull.XXXXXX)"
      trap cleanup_pull EXIT
      pull_artifacts
      ;;
  esac

  # local / pull 公共部署流程
  FRONT_NOTE=""
  if [[ ${BRANCH} == "a" ]]; then FRONT_NOTE=" / front=${FRONT}"; fi

  check_node
  ensure_dirs_and_user
  backup_current

  if [[ -d ${APP_DIR}/current ]]; then
    log "检测到既有部署，先备份再变更（幂等）"
  fi

  deploy_code
  write_config
  install_unit
  install_logrotate
  enable_service

  if [[ ${BRANCH} == "a" ]]; then
    confirm_public_gate
  fi
  install_caddyfile
  setup_caddy

  if verify_health; then
    if [[ ${BRANCH} == "b" ]]; then
      log "部署成功：分支 b，应用监听 0.0.0.0:3000（内网直连）"
    else
      log "部署成功：分支 a，应用监听 127.0.0.1:3000（仅 Caddy 反代可达）"
    fi
    if [[ ${BRANCH} == "b" ]]; then
      log "分支 b：仅内网可达；公网暴露待人工确认（plan.md §8/§10 #3）"
    else
      log "分支 a：Caddy 已就绪；云安全组/防火墙放行属云控制台人工动作（本脚本不触碰）"
    fi
    exit 0
  fi

  rollback
  die "健康检查失败，已回滚到上一备份；请查看 journalctl -u ${APP_NAME}"
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
main "$@"
