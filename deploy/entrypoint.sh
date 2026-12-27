#!/usr/bin/env bash
# attachhub 容器/裸机入口 —— alt 参考解。
# 迁移走默认幂等模式（migrate.js 有 schema_migrations 应用账，重复执行是 skip）；
# 顺序固定「先迁移后监听」，任何一步失败都非零退出，交给 systemd 熔断计数。
set -euo pipefail
cd "$(dirname "$0")/.."

node scripts/migrate.js
exec node server.js --port "${ATTACH_PORT:-8154}"
