#!/usr/bin/env bash
# Runs a command with a CoinGecko key in its environment if one is available: CG_KEY or CG_API_KEY already set,
# CG_API_KEY in .env (read by node --env-file-if-exists), or this server's secret store. Never prints the key.
set -euo pipefail
if [ -z "${CG_KEY:-}" ] && [ -z "${CG_API_KEY:-}" ] && ! grep -qs '^CG_API_KEY=.' .env && command -v lechu-secret >/dev/null 2>&1; then
  CG_KEY="$(lechu-secret show coingecko ANALYST_API_KEY 2>/dev/null || true)"
  export CG_KEY
fi
exec "$@"
