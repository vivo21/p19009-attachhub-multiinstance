#!/usr/bin/env bash
# 一键判分（TASK.md §6）：装依赖 → 构建前端 → 迁移灌数（global-setup 里重建库）→ 30 例。
# 前置：本机 PostgreSQL 17 在 127.0.0.1:5433（postgres/clawhunt123），判分端口空闲。
set -euo pipefail
cd "$(dirname "$0")/.."

npm ci --no-audit --no-fund
npm --prefix web ci --no-audit --no-fund
npm --prefix web run build

npx vitest run --config vitest.config.ts --reporter=verbose
