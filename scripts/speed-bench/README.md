# Speed bench

Times server responses of the production web build against real data.

## Metric

- **Primary:** server time to first byte (curl `%{time_starttransfer}`) on localhost against
  `next build` + `next start`. It covers every page route and every GET API route those pages
  call on first load. Each route gets 5 warm-up hits, then 30 timed sequential hits. The bench
  reports p50 and p95. The target is p50 below 15 ms on every route, with p95 reported as measured.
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
node scripts/speed-bench/bench.mjs build              # next build, bench sync URL baked in
node scripts/speed-bench/bench.mjs discover           # headless first load of each page, records GET /api calls
node scripts/speed-bench/bench.mjs run --label base --vitals
node scripts/speed-bench/bench.mjs diff base next     # p50/p95 deltas and API body equality
```

The web server runs on port 6120 and the sync server on 6121 (override with
`STASH_BENCH_WEB_PORT` and `STASH_BENCH_SYNC_PORT`). The script stops if a port is busy and refuses
5340/5341. It starts both servers itself and stops them by process group before it exits.
`STASH_BENCH_WARM` and `STASH_BENCH_HITS` change the hit counts. `--only TEXT` limits a run to matching routes.

Output goes to `scripts/speed-bench/results/`, which Git ignores because it contains library data:
`first-load-api.json`, `<label>/results.json`, `<label>/table.md`, server logs and API response bodies
for `diff`. Route names in tables replace IDs and query values with placeholders.

Auth runs in `open` mode on the snapshot's personal workspace. `/connect-agents` returns 404 unless
the agent-connect feature flag is set. The bench reports that status as it is.
