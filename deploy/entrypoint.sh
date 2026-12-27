#!/usr/bin/env bash
# attachhub 容器/裸机入口 —— 参考解：先迁移后监听，迁移走应用账（scripts/migrate.js 默认模式），
# 同一库重复执行是幂等空操作（TASK.md §3.5）。迁移失败不监听，退出码透传给守护。
set -euo pipefail
cd "$(dirname "$0")/.."

if [ "${1:-}" = "--migrate-only" ]; then
  node scripts/migrate.js
  exit $?
fi

node scripts/migrate.js
exec node server.js --port "${ATTACH_PORT:-8154}"
