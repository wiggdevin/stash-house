#!/usr/bin/env bash
# `pnpm check`: every check this repo has (types, tests, secret scan). Done means it exits 0.
#
# The checkout's data/ is the LIVE V2 database. Only apps/web/vitest.config.ts forces temp paths; the other
# packages fall back to <repo>/data/ when STASH_DB, STASH_CANVAS_DB or STASH_STORE_MEDIA are unset
# (packages/data/src/config.ts, apps/sync/src/config.ts). So this script refuses to run until all three point
# outside data/. Example:
#   d=$PWD/.tmp/data-check; mkdir -p "$d/store"
#   STASH_AUTH_MODE=open STASH_DB=$d/stash.db STASH_CANVAS_DB=$d/canvas.db STASH_STORE_MEDIA=$d/store pnpm check
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
fail() { echo "check: $*" >&2; exit 2; }

# Real path of $1, resolved through its nearest existing parent (the target may not exist yet).
real_path() {
  local p="$1" rest=""
  while [ ! -d "$p" ]; do
    rest="/$(basename "$p")$rest"
    p="$(dirname "$p")"
  done
  echo "$(cd "$p" && pwd -P)$rest"
}

live="$(real_path "$root/data")"
for name in STASH_DB STASH_CANVAS_DB STASH_STORE_MEDIA; do
  value="${!name:-}"
  [ -n "$value" ] || fail "$name is unset. Point STASH_DB, STASH_CANVAS_DB and STASH_STORE_MEDIA at copies outside data/ (see tools/check.sh)."
  case "$value" in /*) ;; *) fail "$name must be an absolute path (pnpm -r runs each package in its own folder): $value" ;; esac
  case "/$value/" in */../*) fail "$name must not contain '..': $value" ;; esac
  case "$(real_path "$value")/" in
    "$live"/*) fail "$name points into the live data/ folder: $value" ;;
  esac
done
for name in STASH_SYNC_URL NEXT_PUBLIC_STASH_SYNC_URL; do
  case "${!name:-}" in *:5340*|*:5341*) fail "$name uses a live port (5340/5341): ${!name}" ;; esac
done
# next typegen (in the web typecheck) writes into distDir; keep it off the shared apps/web/.next.
export STASH_AUTH_MODE=open
export STASH_NEXT_DIST="${STASH_NEXT_DIST:-.tmp/next-check}"

cd "$root"
echo "check: typecheck"
pnpm -r typecheck
echo "check: test"
pnpm -r test

if command -v gitleaks >/dev/null 2>&1; then
  # Scan a copy of the tracked files only: the checkout also holds data/, capture/ and .tmp/ (never read them).
  scan="$(mktemp -d)"
  trap 'rm -rf "$scan"' EXIT
  git ls-files -z | while IFS= read -r -d '' f; do
    if [ -f "$f" ] && [ ! -L "$f" ]; then printf '%s\0' "$f"; fi
  done | rsync -a --from0 --files-from=- ./ "$scan/"
  echo "check: gitleaks"
  gitleaks dir "$scan" --config "$root/.gitleaks.toml" --redact --no-banner
else
  echo "check: gitleaks not installed; secret scan skipped" >&2
fi
echo "check: ok"
