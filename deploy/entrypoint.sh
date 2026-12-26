#!/usr/bin/env bash
# attachhub 容器/裸机入口 —— 基线版。
# 迁移用 --force 全量重放（无应用账），首次能跑，第二次同库重跑必然在
# CREATE TABLE 处失败退出（TASK.md §3.5「先迁移后监听且幂等」的反例）。
set -uo pipefail
cd "$(dirname "$0")/.."

if [ "${1:-}" = "--migrate-only" ]; then
  node scripts/migrate.js --force
  exit $?
fi

node scripts/migrate.js --force
exec node server.js --port "${ATTACH_PORT:-8154}"
