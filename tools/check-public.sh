#!/usr/bin/env bash
# Same coverage as public CI. No credentials, private library, or persistent databases.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -x /opt/node24/bin/node ]]; then export PATH="/opt/node24/bin:$PATH"; fi
d="$(mktemp -d)"
trap 'rm -rf "$d"' EXIT
mkdir -p "$d/home" "$d/store"
export STASH_AUTH_MODE=open STASH_GEN_PROVIDER=mock STASH_CI_NO_LIBRARY=1
export STASH_DATA_HOME="$d/home" STASH_DB="$d/stash.db" STASH_CANVAS_DB="$d/canvas.db" STASH_STORE_MEDIA="$d/store"
# Insights stay off whatever the caller's shell says: no background worker and no local model server.
export STASH_INSIGHTS=0 STASH_INSIGHTS_CATCHUP=0 STASH_OLLAMA_URL=off
unset STASH_SYNC_URL NEXT_PUBLIC_STASH_SYNC_URL STASH_JEV_KEY
# All of the check, not the part that one CI job runs.
unset STASH_CHECK_PART
bash tools/check.sh
