# Verification and release boundaries

## Public development

Work from `wiggdevin/stash-house` on a feature branch based on `origin/main`.
Keep public PRs free of customer data, screenshots of private work, credentials and machine-specific paths.
Before opening a PR, review the complete diff and get the required independent review.

Use Node 24 and pnpm 12.21.0. On Claude cloud machines put
`export PATH="/opt/node24/bin:$PATH"` first in each shell if the default Node is older.
Run from the repository root.

```sh
pnpm install --frozen-lockfile
bash tools/check-public.sh
```

The public check creates disposable databases and media storage. It runs type checks,
tests and the secret scan when gitleaks is installed. It excludes the private library
tests. Linux also excludes Mac-specific cases. Report exclusions and unavailable tools.

Render tests need ffmpeg and headless Chromium. ffmpeg and ffprobe are looked for at
`STASH_FFMPEG_PATH` and `STASH_FFPROBE_PATH`, then in Homebrew's folder, then on `PATH`.
Chromium comes from Playwright's cache folder, at the revision that `playwright-core` pins:
`pnpm --filter @stash/maker exec playwright-core install --only-shell chromium`.
For another build set `STASH_CHROMIUM_PATH`. Where a tool is missing its tests are skipped
with a message. With `CI` set they fail instead. A version manager's stand-in for ffmpeg does not work, because the
tools run without `PATH`: set the two paths to the real programs.
Chromium's sandbox stays on. So it does not start as root, and Ubuntu has to allow unprivileged user namespaces
as the `renders` job does. Without Chromium installed these tests are skipped.
CI splits the check over two jobs with `STASH_CHECK_PART`: `renders` runs the maker package
and the web test files that look for one of the two tools, `rest` runs everything else.
Neither runs the web files listed in `tools/ci/needs-library-web.txt` and
`tools/ci/mac-only-web.txt`; most of the second list needs ffmpeg and has not been moved over yet.
On Linux the Motion Studio tests need Inter as the system font, which is close to the
Mac's; the `renders` job in `.github/workflows/check.yml` shows how to set it.
The HEIC, TIFF and BMP conversion tests and the crop pixel tests need ImageMagick 7 (`magick`). Without it the
conversion tests are skipped, and the crop pixel tests fail, or are skipped with `CI` set. CI installs it for
the `rest` part and stops when it lacks a format.

Run one suite per host at a time because the sync tests reserve fixed ports.

For a separate full-library check on a workstation with a read-only reference library,
unset `STASH_CI_NO_LIBRARY`. Use a fresh temporary directory for every run.

```sh
d=$(mktemp -d) || exit 1
mkdir -p "$d/store" || exit 1
STASH_AUTH_MODE=open STASH_GEN_PROVIDER=mock STASH_DB="$d/stash.db" \
  STASH_CANVAS_DB="$d/canvas.db" STASH_STORE_MEDIA="$d/store" pnpm check
```

For UI work, validate the relevant desktop and mobile flows in a separate preview.
Do not run a development server on the operator's live ports.

## Operator checks

The application runs separately from the development clone. The database, canvas
database and uploads stay together under the operator's existing service data directory.
The check and switch share `tools/switch/live-values.mjs`. It expands home-relative
paths on the machine running the command. Keep actual home paths out of Git.

Rehearse on macOS using the disposable switch suite. It exercises a real temporary
SQLite backup, schema changes, local probes and rollback with simulated launch jobs.
This does not test a deployed build, actual launch agents or production traffic.

```sh
pnpm --filter @stash/data exec vitest run test/check-guard.test.ts test/switch-small.test.ts
```

All live commands (`status`, `switch`, `start-old`) require a valid local release pair.
Missing or invalid configuration returns refusal code 40 before contacting any service.
The check script reads just the protected paths. The rehearsal uses a disposable home.

The probe asks the web server three things on `127.0.0.1` and checks that the sync port accepts.
`GET /api/health` says `{"ready":true}` (200) when stash.db and canvas.db open and the store marker
matches, or `{"ready":false}` (503), and never why. It answers this machine only, with sign-in off or on.
The pages must answer too: 200 with sign-in off, 403 with sign-in on. With sign-in on nothing here
looks behind the sign-in, so open the app once by hand after a switch.

- A release from before the health route answers 404 there with sign-in off, and can still be the old
  release. With sign-in on it answers 403 like a broken one, so then both releases must have the route.
- The web job needs `STASH_DB`, `STASH_CANVAS_DB` and `STASH_STORE_MEDIA`. Without `STASH_CANVAS_DB` it looks
  for canvas.db inside the release folder and reports not ready.
- Build a release with the `STASH_AUTH_MODE` it will run with.

A live switch is a separate operator action. It requires explicit release approval,
an idle service, a verified backup and two verified release builds. Only on the operator
machine, keep the pair in `~/.config/stash-house/releases.json` with fields
`oldRelease` and `newRelease` containing distinct lowercase Git IDs (7–40 hex digits).
They name directories under `~/.local/share/stash-house-v2/releases`. Never reuse a
previous pair for a new rollout. No live command should be run from a cloud thread.
