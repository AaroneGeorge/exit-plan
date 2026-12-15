#!/usr/bin/env bash
# Key-leak check (spec 10, M7). Runs as a test (test/key-check.test.ts), as the pre-commit hook, and before every deploy.
#  1. Without the key: the built page (web/dist) must never talk to CoinGecko directly or mention its key header, and
#     no tracked file may hold a CoinGecko-style key assignment.
#  2. With the key (CG_KEY, CG_API_KEY, .env, or this server's secret store): its value must not appear in any tracked or
#     staged file, the built page, the Worker bundle, local data (recorder, replay-raw, state, runs, fixtures, config),
#     or any commit in the git history.
#  3. The devnet hot-wallet secret (EXITPLAN_DEVNET_KEY, or this server's secret store): no tracked file may assign it, and
#     when it is available its value must not appear in any tracked, staged or local data file or in the git history.
#     Skipped quietly when the secret is not available (judges do not have it).
# Prints only file names, never the key.
#   scripts/check-no-key.sh            fails if the key is not available
#   KEYLESS_OK=1 scripts/check-no-key.sh   runs part 1 only when no key is available (judges without a key)
#   ROOT=<dir> scripts/check-no-key.sh     checks another tree (the test plants a fake key in a copy)
set -euo pipefail
cd "${ROOT:-$(dirname "$0")/..}"
fail=0

# ---- part 1: structure (no key needed)
if [ -d web/dist ]; then
  bad=$(grep -rlE 'pro-api\.coingecko\.com|x-cg-pro-api-key|x_cg_pro_api_key' web/dist 2>/dev/null || true)
  if [ -n "$bad" ]; then echo "BUILT PAGE mentions the CoinGecko API host or key name (the browser must only call our server):"; echo "$bad"; fail=1; fi
fi
listed=$( { git ls-files 2>/dev/null; git diff --cached --name-only 2>/dev/null; } | sort -u)
assign=$(printf '%s\n' "$listed" | while read -r f; do [ -f "$f" ] && grep -lE '^(export )?(CG_API_KEY|CG_KEY|COINGECKO_API_KEY)=["'"'"']?[^"'"'"'$ ]' "$f" 2>/dev/null || true; done | grep -v '^\.env\.example$' || true)
if [ -n "$assign" ]; then echo "A tracked file assigns a CoinGecko key:"; echo "$assign"; fail=1; fi

# ---- part 3: the devnet hot-wallet secret
dassign=$(printf '%s\n' "$listed" | while read -r f; do [ -f "$f" ] && grep -lE '^(export )?EXITPLAN_DEVNET_KEY=["'"'"']?[1-9A-HJ-NP-Za-km-z]' "$f" 2>/dev/null || true; done)
if [ -n "$dassign" ]; then echo "A tracked file assigns the devnet wallet secret:"; echo "$dassign"; fail=1; fi
DKEY="${EXITPLAN_DEVNET_KEY:-}"
if [ -z "$DKEY" ] && [ -z "${ROOT:-}" ] && command -v lechu-secret >/dev/null 2>&1; then DKEY="$(lechu-secret show longtail EXECUTOR_KEY 2>/dev/null || true)"; fi
if [ -n "$DKEY" ]; then
  umask 077
  dpat=$(mktemp "${TMPDIR:-/tmp}/cnk.XXXXXX")
  printf '%s\n' "$DKEY" > "$dpat"; unset DKEY
  dfiles=$( { printf '%s\n' "$listed"; find spike recorder replay-raw state runs fixtures config web/dist worker/dist worker/.wrangler -type f 2>/dev/null || true; } | sort -u )
  dhits=$(printf '%s\n' "$dfiles" | while read -r f; do [ -f "$f" ] && grep -lF -f "$dpat" -- "$f" 2>/dev/null || true; done)
  dhist=""
  if git rev-parse --verify -q HEAD >/dev/null 2>&1; then dhist=$(git rev-list --all | xargs -r git grep -lF -f "$dpat" 2>/dev/null || true); fi
  rm -f "$dpat"
  if [ -n "$dhits" ]; then echo "DEVNET WALLET SECRET FOUND in:"; echo "$dhits"; fail=1; fi
  if [ -n "$dhist" ]; then echo "DEVNET WALLET SECRET FOUND in git history (commit:path):"; echo "$dhist"; fail=1; fi
fi

# ---- part 2: the key's value
KEY="${CG_KEY:-${CG_API_KEY:-}}"
if [ -z "$KEY" ] && [ -f .env ]; then KEY=$(sed -n 's/^CG_API_KEY=//p' .env | head -1 | tr -d '"'"'"' \r'); fi
if [ -z "$KEY" ] && command -v lechu-secret >/dev/null 2>&1; then KEY="$(lechu-secret show coingecko ANALYST_API_KEY 2>/dev/null || true)"; fi
if [ -z "$KEY" ]; then
  if [ "${KEYLESS_OK:-}" = 1 ]; then echo "check-no-key: no key available; structural checks only"; exit $fail; fi
  echo "check-no-key: key not available, cannot check" >&2; exit 1
fi
# The key goes to grep through a private file, never on a command line (where other processes could read it).
umask 077
pat=$(mktemp "${TMPDIR:-/tmp}/cnk.XXXXXX"); trap 'rm -f "$pat"' EXIT
printf '%s\n' "$KEY" > "$pat"; unset KEY
files=$( { printf '%s\n' "$listed"; find spike recorder replay-raw state runs fixtures config web/dist worker/dist worker/.wrangler -type f 2>/dev/null || true; } | sort -u )
hits=$(printf '%s\n' "$files" | while read -r f; do [ -f "$f" ] && grep -lF -f "$pat" -- "$f" 2>/dev/null || true; done)
# Every commit on every branch: a key that was committed and later removed is still a leak once pushed.
hist=""
if git rev-parse --verify -q HEAD >/dev/null 2>&1; then
  hist=$(git rev-list --all | xargs -r git grep -lF -f "$pat" 2>/dev/null || true)
fi
if [ -n "$hits" ]; then echo "KEY FOUND in:"; echo "$hits"; fail=1; fi
if [ -n "$hist" ]; then echo "KEY FOUND in git history (commit:path):"; echo "$hist"; fail=1; fi
[ $fail = 0 ] && echo "check-no-key: clean" || exit 1
