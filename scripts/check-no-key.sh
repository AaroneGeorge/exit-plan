#!/usr/bin/env bash
# Fails if the CoinGecko key value appears in any tracked or staged file, or in local data (recorder, replay-raw, state, runs, fixtures, config).
# Prints only file names, never the key. Usage: scripts/check-no-key.sh   (also run by the pre-commit hook)
set -euo pipefail
cd "$(dirname "$0")/.."
KEY="${CG_KEY:-$(lechu-secret show coingecko ANALYST_API_KEY 2>/dev/null || true)}"
if [ -z "$KEY" ]; then echo "check-no-key: key not available, cannot check" >&2; exit 1; fi
files=$( { git ls-files; git diff --cached --name-only; find spike recorder replay-raw state runs fixtures config -type f 2>/dev/null || true; } | sort -u )
hits=$(printf '%s\n' "$files" | while read -r f; do [ -f "$f" ] && grep -lF -- "$KEY" "$f" 2>/dev/null || true; done)
unset KEY
if [ -n "$hits" ]; then echo "KEY FOUND in:"; echo "$hits"; exit 1; fi
echo "check-no-key: clean"
