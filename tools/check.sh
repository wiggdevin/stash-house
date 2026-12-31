#!/usr/bin/env bash
# `pnpm check`: every check this repo has (types, tests, secret scan). Done means it exits 0.
#
# Protect this checkout, its main worktree and the separate live service. Outside the web tests,
# packages fall back to <repo>/data/ when STASH_DB, STASH_CANVAS_DB or STASH_STORE_MEDIA are unset
# (packages/data/src/config.ts, apps/sync/src/config.ts). So this script refuses to run until all three point
# outside data/. Example:
#   d=$PWD/.tmp/data-check; mkdir -p "$d/store"
#   STASH_AUTH_MODE=open STASH_DB=$d/stash.db STASH_CANVAS_DB=$d/canvas.db STASH_STORE_MEDIA=$d/store pnpm check
set -euo pipefail

unset CDPATH
root="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
fail() { echo "check: $*" >&2; exit 2; }

# Real path of $1, resolved through its nearest existing parent (the target may not exist yet). A symbolic link at
# any level is followed first, a link to a file or a dangling link included.
real_path() {
  local p="$1" rest="" target hops=0
  while :; do
    if [ -L "$p" ]; then
      hops=$((hops + 1))
      [ "$hops" -le 40 ] || fail "too many symbolic links in $1"
      target="$(readlink "$p")"
      case "$target" in /*) p="$target" ;; *) p="$(dirname "$p")/$target" ;; esac
    elif [ -d "$p" ]; then
      break
    else
      rest="/$(basename "$p")$rest"
      p="$(dirname "$p")"
    fi
  done
  # Below a folder that does not exist yet, '..' cannot be resolved; a writer that creates the folder would climb.
  case "$rest/" in */../*) fail "a path below a folder that does not exist must not contain '..': $1" ;; esac
  p="$(phys_dir "$p")"
  echo "${p%/}$rest"
}

# Physical path of an existing folder: every link and '..' resolved by the file system, never lexically.
phys_dir() { (cd -P -- "$1" && pwd -P); }

# $1 with its folder resolved physically and its last part kept as named, never followed (a file or a folder link
# inside data/ that points out is still in data/).
parent_path() {
  local d b rest=""
  d="$(dirname "$1")"
  b="$(basename "$1")"
  while [ ! -d "$d" ]; do
    rest="/$(basename "$d")$rest"
    d="$(dirname "$d")"
  done
  d="$(phys_dir "$d")"
  echo "${d%/}$rest/$b"
}

# The live data folders: this checkout's data/, the main checkout's data/ (in a git worktree, $root/data is not the
# live one) and the folder of the live database that tools/switch/live.mjs names. That path is read with the switch
# tool's own parser; if it cannot be read, or is not absolute, nothing runs (a changed format must not drop a root).
live_roots=("$root/data")
common="$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
if [ -n "$common" ]; then live_roots+=("$(dirname "$common")/data"); fi
live_db="$(node --input-type=module -e '
  const { pathToFileURL } = await import("node:url");
  const { livePaths } = await import(pathToFileURL(process.argv[1]).href);
  const { db } = livePaths(pathToFileURL(process.argv[2]));
  if (typeof db !== "string" || !db) throw new Error("no db value");
  process.stdout.write(db);
' "$root/tools/switch/live-values.mjs" "$root/tools/switch/live.mjs" 2>/dev/null)" ||
  fail "cannot read the live database path from tools/switch/live.mjs (LIVE-JSON block, \"db\" key); refusing to run"
case "$live_db" in /*) ;; *) fail "the live database path in tools/switch/live.mjs is not absolute: $live_db" ;; esac
live_roots+=("$(dirname "$live_db")")
live=()
for r in "${live_roots[@]}"; do live+=("$(real_path "$r")"); done
for name in STASH_DB STASH_CANVAS_DB STASH_STORE_MEDIA; do
  value="${!name:-}"
  [ -n "$value" ] || fail "$name is unset. Point STASH_DB, STASH_CANVAS_DB and STASH_STORE_MEDIA at copies outside data/ (see tools/check.sh)."
  case "$value" in /*) ;; *) fail "$name must be an absolute path (pnpm -r runs each package in its own folder): $value" ;; esac
  case "/$value/" in */../*) fail "$name must not contain '..': $value" ;; esac
  # Both the path as named (a link inside data/ pointing out is still in data/) and the link target are checked.
  resolved="$(real_path "$value")/"
  named="$(parent_path "$value")/"
  for l in "${live[@]}"; do
    for candidate in "$resolved" "$named"; do
      case "$candidate" in
        "$l"/*) fail "$name points into the live data/ folder ($l): $value" ;;
      esac
    done
  done
done
for name in STASH_SYNC_URL NEXT_PUBLIC_STASH_SYNC_URL; do
  case "${!name:-}" in *:5340*|*:5341*) fail "$name uses a live port (5340/5341): ${!name}" ;; esac
done
# next typegen (in the web typecheck) writes into distDir; keep it off the shared apps/web/.next.
export STASH_AUTH_MODE=open
export STASH_NEXT_DIST="${STASH_NEXT_DIST:-.tmp/next-check}"

cd "$root"
# Folders this run makes for itself, and removes. Set here, so nothing inherited is ever removed.
stand_in="" scan=""
trap 'rm -rf ${stand_in:+"$stand_in"} ${scan:+"$scan"}' EXIT
# Only the stand-in run below sets this. Inherited, it would cut every web run down to those few files.
unset STASH_CI_STAND_IN
# CI runs this in two jobs side by side: `renders` is every test that draws with ffmpeg or headless Chromium, `rest` is
# everything else. Unset, both run here, one after the other.
part="${STASH_CHECK_PART:-all}"
case "$part" in all | rest | renders) ;; *) fail "STASH_CHECK_PART must be all, rest or renders: $part" ;; esac
# In apps/web a test file that looks for one of the two tools is a render test. They are found by that, not from a list,
# so a new one is in exactly one of the two parts. It has to name the function itself: through a helper it is not seen
# here, and then it runs in `rest`, where the tools are missing.
web_renders=()
if [ "$part" != all ]; then
  while IFS= read -r f; do web_renders+=("$f"); done < <(
    cd apps/web && grep -rlE 'resolveFfmpeg|resolveChromium|hasFfmpeg' test --include='*.test.ts' --include='*.test.tsx' | sort
  )
  [ "${#web_renders[@]}" -gt 0 ] || fail "found no render tests in apps/web/test"
fi

if [ "$part" = renders ]; then
  # Both run, whatever the first one says, so that one run of the job shows everything that is wrong.
  # These tests start programs, and one runner can be half as fast as the next, so a test that names no limit gets 20 s
  # instead of 5.
  failed=""
  echo "check: test @stash/maker"
  pnpm --filter @stash/maker test --testTimeout=20000 || failed=" @stash/maker"
  # The lists in tools/ci still leave files out here (apps/web/vitest.config.ts), so fewer may run than are named.
  echo "check: test @stash/web (the render test files)"
  pnpm --filter @stash/web test --testTimeout=20000 "${web_renders[@]}" || failed="$failed @stash/web"
  if [ -n "$failed" ]; then echo "check: render tests failed in:$failed" >&2; exit 1; fi
  echo "check: ok (renders)"
  exit 0
fi

echo "check: typecheck"
pnpm -r typecheck
echo "check: test"
# The sync test fixture leases six fixed ports (5540-5545, apps/sync/test/fixture.ts). apps/web, apps/sync and
# packages/agent all start it, so in parallel they race for those ports and a suite fails with "isolated test ports
# unavailable". The other packages run in parallel first; those three run one after another.
port_packages=(@stash/agent @stash/web @stash/sync)
others=()
for p in "${port_packages[@]}"; do others+=(--filter "!$p"); done
if [ "$part" = rest ]; then others+=(--filter "!@stash/maker"); fi
pnpm -r "${others[@]}" test
for p in "${port_packages[@]}"; do
  echo "check: test $p"
  if [ "$part" = rest ] && [ "$p" = @stash/web ]; then
    pnpm --filter "$p" test "${web_renders[@]/#/--exclude=}"
  else
    pnpm --filter "$p" test
  fi
done
# Without the reference library the run above leaves out the web files that load it. Those that only need some library
# run here, in both CI and check-public.sh, on an invented one with databases of its own.
if [ "${STASH_CI_NO_LIBRARY:-}" = 1 ]; then
  echo "check: test @stash/web (on the stand-in library)"
  stand_in="$(mktemp -d)"
  # mktemp follows TMPDIR, which could point into a live folder.
  for l in "${live[@]}"; do
    case "$(real_path "$stand_in")/" in "$l"/*) fail "the temporary folder is inside the live data/ folder ($l): $stand_in" ;; esac
  done
  mkdir "$stand_in/store"
  node tools/ci/stand-in-library.mjs "$stand_in/home"
  STASH_CI_STAND_IN=1 STASH_DATA_HOME="$stand_in/home" STASH_DB="$stand_in/stash.db" \
    STASH_CANVAS_DB="$stand_in/canvas.db" STASH_STORE_MEDIA="$stand_in/store" pnpm --filter @stash/web test
fi

if command -v gitleaks >/dev/null 2>&1; then
  # Scan a copy of the tracked files only: the checkout also holds data/, capture/ and .tmp/ (never read them).
  scan="$(mktemp -d)"
  git ls-files -z | while IFS= read -r -d '' f; do
    if [ -f "$f" ] && [ ! -L "$f" ]; then printf '%s\0' "$f"; fi
  done | rsync -a --from0 --files-from=- ./ "$scan/"
  echo "check: gitleaks"
  gitleaks dir "$scan" --config "$root/.gitleaks.toml" --redact --no-banner
else
  echo "check: gitleaks not installed; secret scan skipped" >&2
fi
echo "check: ok$([ "$part" = all ] || echo " ($part)")"
