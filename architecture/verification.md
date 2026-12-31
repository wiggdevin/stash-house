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
The web files in `tools/ci/stand-in-library-web.txt` need a library, but not the real one: 400 pictures or more, with their
files on disk. `rest` runs them last, on an invented one from `tools/ci/stand-in-library.mjs`.
Neither runs the web files listed in `tools/ci/needs-library-web.txt`, which need the real library, and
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

## Backup and restore

`tools/backup/backup.mjs` copies every store into one new folder. `tools/backup/restore.mjs` puts such a folder back
into an empty one. Neither has a default path or takes one from the environment; `STASH_DATA_HOME` is read only to
refuse writing into the read-only library. Run both with Node 24 from the repository root, only on the operator machine,
never from a cloud thread.

| In the backup | From |
|---|---|
| `stash.db`, `canvas.db` | `--db`, `--canvas-db` |
| `store/`, with its layout marker | `--store`, the folder `STASH_STORE_MEDIA` names |
| `agent-run-journal/`, when there is one | beside `--db`, so give exactly the path in `STASH_DB`: the undo data of agent runs without a receipt yet |
| `library/` | `--library`, the folder `STASH_DATA_HOME` names; say `--without-library` to leave it out |

Not in it: caches and scratch folders beside `stash.db` (`media-previews`, `ephemeral`, `motion-work`), agent command
line homes and run tokens (`agent-work`, `agent-run-credentials`, which hold sign-ins), `savee-sync`, and canvas edits a
browser made offline and has not sent. A backup holds chats and sessions, so keep it as private as the live data.

### Take a backup

The app may be running and writing. The folder after `--out` must exist, so an unplugged disk is an error and not a new
folder. A link in a folder stops the backup, which names it. To back up a restored copy, let the sync server open it
once first; until then it cannot start while the backup reads `canvas.db`.

```sh
node tools/backup/backup.mjs --db <full path>/stash.db --canvas-db <full path>/canvas.db \
  --store <full path>/store --library <full path> --out <full path of an existing folder>
```

Exit code 0 and `"backedUp": true` mean that every byte was read back and matched. The new folder is called
`stash-<UTC time>`. While it is being built the name ends in `.partial`; a folder that keeps that ending was stopped
half way. It is listed under `unfinished`, is never restored, and can be deleted by hand when no other backup is running.
`takenAt` is the time the databases were copied. Work saved after it goes into the next backup.

Exit code 1 means there is no new backup. When `error` says that `stash.db` names files that are missing from the live
folders, the live library has already lost them; `missing` has the full list. Look for them in an older backup first. To
go on without one, add `--known-missing <path>`, once for each file, with the path exactly as `missing` shows it. The
same option accepts a file the disk cannot read any more, and an upload that has lost its row in `stash.db`, which the
app no longer shows. A file that goes missing later still stops the next backup.

Read these fields of a successful run too. `leftOut` lists files the backup skipped and why. An upload that is there
every time has no row in `stash.db`. `goneBefore` counts deleted files that only a canvas, a chat, a receipt or a quoted
address still names; the live app cannot show them either. `unreadableCanvases` counts canvases that were copied as they
are but could not be read; `manifest.json` names them. Open those in the live app.

With the app stopped, a `-wal` and a `-shm` file may stay beside each live database. The `-wal` can hold saved work.
Never delete it, and never copy a database without it; the next start of the app takes it in.

### Restore

```sh
node tools/backup/restore.mjs --from <full path>/stash-<UTC time> --to <full path of a new or empty folder>
```

It checks the whole backup against its manifest before it makes anything, and never overwrites or deletes. Exit code 0
prints the `STASH_*` values that point the app at the restored folder. After exit code 1 the target is not usable, even
if it holds files. Fix the cause and restore into another folder.

### Restore drill

Do this after the first backup, after a change to a store, and on a regular day. It touches nothing live.

1. Take a backup, or pick the newest one, and restore it into a new folder outside the live data.
2. Check that both commands exit 0, that `files` and `rows` are the same in both, and that they fit the size of the library.
3. Open both databases and the media store with the app's own code, on a port nothing else uses. Take the values from
   `env`.

   ```sh
   STASH_AUTH_MODE=open STASH_SYNC_PORT=6041 STASH_DB=<env> STASH_CANVAS_DB=<env> STASH_STORE_MEDIA=<env> \
     pnpm --filter @stash/sync start
   ```

   `stash sync listening` means that the schema, the layout marker and `canvas.db` were accepted. It says nothing about
   the library or single files. Stop it with Ctrl-C.
4. Open a few pictures and one render from the restored `store/workspaces/personal`, and `library/library.json` with one
   of its pictures.
5. Write down the date, the backup's name and the four results. Then delete the drill folder.

Do not start the web app on a restored copy as part of a drill. When it starts, it goes on with generation jobs that
were open at the time of the backup and contacts their provider.

The tests run on temporary folders, in CI too: `pnpm --filter @stash/data exec vitest run test/backup.test.ts`.
