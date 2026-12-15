#!/usr/bin/env bash
# Runs a command with the devnet hot-wallet secret in EXITPLAN_DEVNET_KEY (read from this server's secret store if not
# already set). Never echoed, never written to a file; the CLI drops it from its environment as soon as it is read.
# Usage: bin/devnet-env.sh bin/cg-env.sh node src/cli.ts dry-run --devnet [...]
set -euo pipefail
if [ -z "${EXITPLAN_DEVNET_KEY:-}" ] && command -v lechu-secret >/dev/null 2>&1; then
  EXITPLAN_DEVNET_KEY="$(lechu-secret show longtail EXECUTOR_KEY 2>/dev/null || true)"
  export EXITPLAN_DEVNET_KEY
fi
exec "$@"
