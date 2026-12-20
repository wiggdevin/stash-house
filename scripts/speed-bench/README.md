# Speed bench

Times server responses of the production web build against real data.

## Metric

- **Primary:** server time to first byte (curl `%{time_starttransfer}`) on localhost against
  `next build` + `next start`. It covers every page route and every GET API route those pages
  call on first load. Each route gets 5 warm-up hits, then 30 timed sequential hits. The bench
  reports p50 and p95. The target is p50 below 15 ms on every route, with p95 reported as measured.
- **Also timed:** one first-load library image (`/media/library/…`) and, when a first screen loads one, a font file.
- **Also reported, not gated:** the first hit after server start (`cold`), the full response time
  (`totalP50`), body size, and, with `--vitals`, FCP, LCP and first-screen script bytes (compressed
  and decoded) from one headless Chromium load of `/` and a canvas page.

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
```

A label is 1–64 letters, digits, `.`, `_` or `-`, starting with a letter or digit. Each run writes a new folder
under `results/`: the script refuses a label that already has results and never deletes a results folder. It checks
the label, discovery file, build and snapshot before it creates anything. `results/` itself must be a real folder,
not a link.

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

Every request a route makes counts toward its status: the cold hit, the warm-ups, the timed hits and the body
capture. The route is marked `FAIL` in the `ok` column, whatever its latency, and `run` exits 1, if any of these
happens:

- a status outside 2xx
- a nonzero curl exit
- a body whose size differs from its `Content-Length`
- hits that do not all share one status
- an error while timing the route
- no valid timed samples

A failed body capture leaves the route's hash empty; partial bodies are never hashed. The report for the other routes
is still written. The one allowed exception is `/connect-agents`, which must return 404 when `STASH_ENABLE_BYOA` is
not `1`.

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
its expected status (2xx, or the `/connect-agents` 404). Otherwise `discover` exits 2, names the failed pages and
leaves the previous `first-load-api.json` in place. Waiting for the network to go idle is best effort: a page that
keeps a connection open gets a `note:` entry, and calls it makes after 15 s are not recorded.

`diff` matches routes by kind and exact request path, query included, and shows only the redacted names. It exits 1
when a route is in only one run, its status or set of statuses changed, it failed in either run, or it recorded an
error status. It also exits 1 when both runs are empty. It reads each `results.json` only as a regular file, not
through a link. Reports from before per-hit statuses were recorded are marked `legacy report` in the note column. It compares API and file bodies byte
for byte (`same bytes`). For pages it compares markup with `<script>` and `<link>` tags removed (`same markup`),
because those tags hold build IDs and the RSC payload. That is not full HTML byte equality. A page whose markup
shows a clock-relative label, such as a board's age, can differ between runs.

`STASH_ENABLE_BYOA` passes through to the servers. Build with `NEXT_PUBLIC_STASH_ENABLE_BYOA=1 STASH_ENABLE_BYOA=1`
to time `/connect-agents` as a real page rather than a 404.

Numbers depend on machine load. Check `uptime` before a run and compare runs made under similar load.

Output goes to `scripts/speed-bench/results/`, which Git ignores because it contains library data:
`first-load-api.json`, `<label>/results.json`, `<label>/table.md`, server logs and API response bodies
for `diff`. Route names in tables replace IDs and query values with placeholders.

Auth runs in `open` mode on the snapshot's personal workspace. Without the flag above, `/connect-agents` returns 404,
and the bench accepts that status for that route only.
