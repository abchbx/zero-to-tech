#!/usr/bin/env bash
# ============================================================================
# backup.sh — photowall 每日备份（db + uploads），保留 14 天
# 建议 cron：17 3 * * * /opt/photowall/deploy/backup.sh
# ============================================================================
set -euo pipefail
export LC_ALL=C

APP_NAME="photowall"
DATA_DIR="/var/lib/${APP_NAME}"
BACKUP_ROOT="/var/backups/${APP_NAME}"
KEEP_DAYS=14
SUDO=""
[[ ${UID:-$(id -u)} -ne 0 ]] && SUDO="sudo"
log() { printf '[backup] %s\n' "$*"; }

ts="$(date +%Y%m%d-%H%M%S)"
dir="${BACKUP_ROOT}/${ts}"
mkdir -p "${BACKUP_ROOT}" "${dir}"

# SQLite 一致性快照：先 checkpoint WAL 再打包
if [[ -f "${DATA_DIR}/db/${APP_NAME}.db" ]]; then
	if command -v sqlite3 >/dev/null 2>&1; then
		${SUDO} sqlite3 "${DATA_DIR}/db/${APP_NAME}.db" "PRAGMA wal_checkpoint(TRUNCATE);" || true
	fi
	tar -C "${DATA_DIR}" -czf "${dir}/db.tar.gz" db
	log "db -> ${dir}/db.tar.gz"
fi

if [[ -d "${DATA_DIR}/uploads" ]]; then
	tar -C "${DATA_DIR}" -czf "${dir}/uploads.tar.gz" uploads
	log "uploads -> ${dir}/uploads.tar.gz"
fi

# 清理过期备份
find "${BACKUP_ROOT}" -maxdepth 1 -type d -name '20*' -mtime +${KEEP_DAYS} -exec rm -rf {} +
log "完成，保留 ${KEEP_DAYS} 天"
