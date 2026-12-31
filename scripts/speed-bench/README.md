# Speed bench

Times server responses of the production web build against real data.

## Metric

- **Primary:** server time to first byte (curl `%{time_starttransfer}`) on localhost against
  `next build` + `next start`. It covers every page route and every GET API route those pages
  call on first load. Each route gets 5 warm-up hits, then 30 timed sequential hits. The bench
  reports p50 and p95. The target is p50 below 15 ms on every route, with p95 reported as measured.
- **Also timed:** one first-load library image (`/media/library/…`) and, when a first screen loads one, a font file.
- **Also reported, not gated on speed:** the first hit after server start (`cold`), the full response time
  (`totalP50`), body size, and, with `--vitals`, FCP, LCP, load event end and first-screen script bytes (compressed
  and decoded) for every page: the median of `STASH_BENCH_VITALS` (default 5) fresh headless Chromium loads. The vitals numbers set no target, but a
  vitals load that fails (see "Pass or fail") fails the run.

## Data

- `STASH_DATA_HOME`: the read-only reference library. The bench only reads it.
- `STASH_BENCH_SNAPSHOT`: a folder holding a backup `stash.db` and `canvas.db`. Each run copies
  them into a new temp directory and deletes the copy at the end. The bench never opens the live databases.
- The media store is an empty temp folder with the layout marker that the database copy expects.
  The bench measures HTML and JSON, not image bytes.

Dynamic segments get real IDs from the database copy and the library at run time: the busiest
library board and user board, a library item and a user item, the canvas with the most makes, a
site make and the top library tag for `/search?q=`. These IDs are never written into Git.

## Use

```sh
export STASH_DATA_HOME=<read-only library> STASH_BENCH_SNAPSHOT=<backup folder>
node scripts/speed-bench/bench.mjs build              # next build into apps/web/.tmp/next-bench, bench sync URL baked in
node scripts/speed-bench/bench.mjs discover           # headless first load of each page, records GET /api calls
node scripts/speed-bench/bench.mjs run --label base --vitals
node scripts/speed-bench/bench.mjs diff base next     # p50/p95 deltas and API body equality
node --test scripts/speed-bench/lib.test.mjs          # helper tests (synthetic data, no servers)
node --test scripts/speed-bench/modes.test.mjs        # every failure kind through every mode (fakes, no servers)
node --test scripts/speed-bench/bench.e2e.test.mjs    # the CLI with fixture servers and headless Chromium
```

`bench.mjs` holds the real servers, curl, browser and lookups. The commands live in `modes.mjs` with those effects
passed in, so the tests run each mode's own code. The pass or fail rule lives in `lib.mjs` (`judge`).

A label is 1–64 letters, digits, `.`, `_` or `-`, starting with a letter or digit. Each run writes a new folder
under `results/`: the script refuses a label that already has results and never deletes a results folder. It checks
the label, discovery file, build and snapshot before it creates anything. `results/` is created (one level only) on
first use and must be a real folder, not a link.

The snapshot folder must be a real folder holding `stash.db` and `canvas.db` as regular files. Links are refused, and
so is a `-wal` or `-journal` file with unsaved changes. Each database is copied byte for byte into a new file in a fresh
temp folder. The source is opened without following links, and the copy is checked to be a separate, complete file.
Only the copies are ever opened, by the bench or by the servers. If setup fails, the temp folder is removed. Cleanup
removes only `stash-speed-*` folders directly inside the system temp folder.

The bench builds into its own folder, `apps/web/.tmp/next-bench`, never the shared `.next`, and refuses to run if
`STASH_NEXT_DIST` is set. Next empties its build folder before it builds, so the bench checks that folder first:

- `apps/web/.tmp` and the build folder must be real folders, not links.
- The build folder must resolve inside `apps/web`.
- Its device and inode must match `apps/web/.tmp/next-bench.owner`, the record the bench wrote when it created the
  folder.

An existing folder the bench did not make is refused and left untouched, and `discover` and `run` serve from that
same checked folder. If you delete the folder, also delete the owner record before the next build.

Every build starts from an empty folder: the bench removes its own checked folder (links inside it are removed, never
followed), then creates it again with a new owner record, so nothing left in it can send Next's writes elsewhere.
Before `next start`, `discover` and `run` walk the folder and refuse a link, a hard-linked file or anything other
than plain files and folders. The one exception is the links Next makes itself for external packages: an entry
directly in `node_modules/` inside the build folder that resolves to a folder inside the repository's
`node_modules`. The walk does not enter them; any other link, anywhere in the folder, is refused. A build that is
refused (a linked `next-env.d.ts`, say) leaves the current build in place.

`next build` also rewrites `apps/web/next-env.d.ts` and may rewrite `apps/web/tsconfig.json`. The build refuses to
start if either is a link or a file with more than one hard link. `next-env.d.ts` is a generated file Git ignores; the
build points it at the bench folder's types. The public checks rewrite the same file for `.tmp/next-check`. Do not run a bench build and the public checks
in the same checkout at once; use a separate checkout when you need them isolated.

## Pass or fail

One rule decides every mode. `run` and `discover` build a report, `judge()` in `lib.mjs` lists every failure it
records, and any failure means exit 1. `diff` runs the same `judge()` on both saved reports, so a run that failed can
never compare cleanly later, even against itself. Setup errors (bad label, busy port, missing build, a server that
does not start) are exit 2. `judge()` works from the raw evidence in the report (statuses, samples, hashes, server
problems), not from the stored `ok` or `failed` fields. Failure kinds:

| Kind | What it means |
|---|---|
| `server-exit` | the web or sync server exited at any point before the bench stopped it, or did not start |
| `server-down` | at the end of the run, sync no longer accepts connections or web no longer answers |
| `status` | a status outside 2xx (the one exception is below), for a curl hit or any document of a browser page load |
| `mixed` | the hits of one route do not all share one status |
| `transfer` | a nonzero curl exit (a timeout after 60 s included), or a body whose size differs from its `Content-Length` |
| `capture` | the body capture failed, or no body was saved for a non-empty response |
| `samples` | no valid timed samples, or a vitals load with no navigation timing |
| `missing` | an expected route, page or vitals page has no record |
| `navigation` | a browser load or its measurement threw, no document was recorded, or the browser did not start |
| `redirect` | a browser load had more than one document (HTTP redirect, script redirect, reload) or moved itself elsewhere |
| `duplicate` | one route recorded twice in a report |
| `error` | an error while timing a route |
| `compare` | (diff) a route is in only one run, or its status or set of statuses changed, or both runs are empty |

Every request a route makes counts toward its status: the cold hit, the warm-ups, the timed hits and the body
capture. A failed route is marked `FAIL` in the `ok` column, whatever its latency; the report for the other routes is
still written. Partial bodies are never hashed. The one allowed exception is `/connect-agents`, which must return 404
when `STASH_ENABLE_BYOA` is not `1`; new reports record that setting (`byoa`).

Each server's exit is recorded the moment it happens. After the last step of a run (vitals included) the bench
checks that sync accepts connections and web answers, then stops both servers and waits for them to exit (SIGKILL
after 10 s). Only then does it read the results: any exit before the stop request, an exit with a crash code while
being stopped, sync not accepting connections, or web not answering fails the run, and the report keeps the reason
under `serverProblems`.

Discovery and vitals use one navigation helper. It records every main-frame document request and response (`docs`)
from before the first request until the last measurement: HTTP redirect hops, script or meta-refresh redirects and
reloads, to the same URL too. A page passes only with exactly one document, answered with its expected status. A
navigation still waiting for its response when measuring ends counts as a document with no status. The page's own
URL is also compared with the one requested, so a client-side route change with no new document fails too.
Documents are watched until the last measurement: network idle (at most 15 s) plus 1.5 s for `discover`, plus 1 s
for vitals. A page that replaces itself only after that window is not seen.
`--vitals` with no page to measure fails. A vitals load that fails keeps only its status, documents and error, not
timings from an error page.

curl runs with `-q` first (no `.curlrc`), without `CURL_HOME` or proxy variables, with `--noproxy '*'`, no redirect
following and no URL globbing, so local configuration cannot change what is timed.

## Servers and options

The web server runs on port 6120 and the sync server on 6121 (override with
`STASH_BENCH_WEB_PORT` and `STASH_BENCH_SYNC_PORT`). The script stops if a port is busy and refuses
5340/5341. It starts both servers itself and stops them by process group before it exits. Before measuring it waits
until sync accepts connections and web answers. If either server fails to start or exits during the run, the run
fails with exit 1 (exit 2 at startup).
`STASH_BENCH_WARM` (a whole number, 0 or more) and `STASH_BENCH_HITS` (a whole number, 1 or more) change the hit counts.
`--only TEXT` limits a run to matching routes. A selection that matches nothing is an error. `notBenched` then lists
every GET handler that run did not time.

`discover` also records every other same-origin first-load GET outside `/_next/` by first path segment and count
(`other:` keys), so coverage gaps are visible: link prefetches of page routes, store media and the site preview frame.
`results.json` lists the GET route handlers that no first load calls under `notBenched`. Every page must load with
its expected status (2xx, or the `/connect-agents` 404) and without a redirect. Otherwise `discover` exits 1, names
the failed pages and leaves the previous `first-load-api.json` in place. Waiting for the network to go idle is best effort: a page that
keeps a connection open gets a `note:` entry, and calls it makes after 15 s are not recorded.

`diff` matches routes by kind and exact request path, query included, and shows only the redacted names. It exits 1
when either report records any failure (see "Pass or fail"), when a route is in only one run, or when a route's status
or set of statuses changed. It also exits 1 when both runs are empty. It reads each `results.json` only as a regular
file, not through a link. Reports from before per-hit statuses were recorded are marked `legacy report` in the note
column; a recorded error status or mixed statuses in them still fail. It compares API and file bodies byte for byte
(`same bytes`). For pages it compares markup with `<script>` and `<link>` tags removed (`same markup`), because those
tags hold build IDs and the RSC payload. That is not full HTML byte equality. A body marked `DIFFERENT` is shown but
does not fail the diff: a page whose markup shows a clock-relative label, such as a board's age, can differ between
runs, so a changed body is something to read, not an automatic failure.

`STASH_ENABLE_BYOA` passes through to the servers. Build with `NEXT_PUBLIC_STASH_ENABLE_BYOA=1 STASH_ENABLE_BYOA=1`
to time `/connect-agents` as a real page rather than a 404.

Numbers depend on machine load. Check `uptime` before a run and compare runs made under similar load.

Output goes to `scripts/speed-bench/results/`, which Git ignores because it contains library data:
`first-load-api.json`, `<label>/results.json`, `<label>/table.md`, server logs and API response bodies
for `diff`. Route names in tables replace IDs and query values with placeholders.

Auth runs in `open` mode on the snapshot's personal workspace. Without the flag above, `/connect-agents` returns 404,
and the bench accepts that status for that route only.
