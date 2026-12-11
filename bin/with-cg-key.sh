#!/usr/bin/env bash
# Runs a command with the CoinGecko key in its environment only (never echoed, never written to a file).
# Usage: bin/with-cg-key.sh node spike/cg.ts /onchain/...
set -euo pipefail
CG_KEY="$(lechu-secret show coingecko ANALYST_API_KEY)"
export CG_KEY
exec "$@"
