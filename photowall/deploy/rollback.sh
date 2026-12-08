#!/usr/bin/env bash
# ============================================================================
# rollback.sh — photowall 回滚到上一 release（current 符号链接切换）
# 用法: ./rollback.sh [--release <ts>]   缺省=切换到 current 之前的最近 release
# 数据不随回滚回退（db/uploads 保留最新）；如需要数据回退用 deploy/backups
# ============================================================================
set -euo pipefail
export LC_ALL=C

APP_NAME="photowall"
APP_DIR="/opt/${APP_NAME}"
RELEASES_DIR="${APP_DIR}/releases"
HEALTH_URL="http://127.0.0.1:3000/healthz"
SUDO=""
[[ ${UID:-$(id -u)} -ne 0 ]] && SUDO="sudo"

log() { printf '[rollback] %s\n' "$*"; }
die() { printf '[rollback][ERROR] %s\n' "$*" >&2; exit 1; }

TARGET=""
while [[ $# -gt 0 ]]; do
	case "$1" in
		--release) TARGET="$2"; shift 2 ;;
		*) die "未知参数: $1" ;;
	esac
done

CURRENT="$(readlink "${APP_DIR}/current" || true)"
if [[ -z ${CURRENT} ]]; then
	die "未找到 current 符号链接"
fi

if [[ -z ${TARGET} ]]; then
	# 选 current 之前（按 mtime）的最近 release
	TARGET="$(ls -1dt "${RELEASES_DIR}"/*/ 2>/dev/null | grep -v "^${CURRENT}/" | grep -v "^${CURRENT}\$" | head -n1 | sed 's:/$::')"
fi
[[ -d ${TARGET} ]] || die "release 不存在: ${TARGET}"
log "回滚: ${CURRENT} -> ${TARGET}"

ln -sfn "${TARGET}" "${APP_DIR}/current.tmp"
mv -Tf "${APP_DIR}/current.tmp" "${APP_DIR}/current"
ln -sfn "${TARGET}/deploy" "${APP_DIR}/deploy"
${SUDO} systemctl restart "${APP_NAME}"

for i in 1 2 3 4 5; do
	body="$(curl -fsS --max-time 3 "${HEALTH_URL}" 2>/dev/null)" || { sleep 1; continue; }
	if [[ ${body} == *'"ok": true'* ]]; then
		log "回滚完成，服务健康: ${HEALTH_URL}"
		exit 0
	fi
	sleep 1
done
die "回滚后健康检查失败，请人工检查 journalctl -u ${APP_NAME}"
