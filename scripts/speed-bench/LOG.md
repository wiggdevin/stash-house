# Speed loop log

Metric and method: [README.md](README.md). Each cycle reruns the full bench on a fresh snapshot copy
with a fresh production build. Times are server TTFB in milliseconds (p50 / p95 over 30 hits).

## Cycle 0: baseline

Misses at p50: `/agent-log` 33.04 / 51.8 and `/api/facets?q=…` 19.45 / 19.99.
Near the line: `/search?q=…` 12.76 / 15.45, `/b/[user board]` 11.75 / 14.25 and `/` 11.15 / 13.9.

Noise floor (two A/A runs of the same build, `base-a` and `base-b`): API routes under 2 ms moved
by up to 1.4 ms (35%), and pages moved by up to 4.9 ms when other jobs were running. Every API body was
identical between runs. Page markup was identical except `/b/[user board]`, whose relative age label
changes with the clock. Rule: rerun any apparent regression before counting it.
Reference for the cycles: `base-c` (same build, markup hashes added).

## Cycle 1: kept

- Route: `/agent-log`, 29.66 / 50.18 → 13.3 / 19.54 (−55%). Markup is identical.
- Profile: 11 ms per render in the page's `time()` helper. `Date#toLocaleString` with options builds a
  new `Intl.DateTimeFormat` for each of up to 2000 calls.
- Change: one module-level `Intl.DateTimeFormat`, plus a guard so an invalid date still prints "Invalid Date".
- No route regressed. The machine was quieter during this run, so most small routes also read lower.
- Checks: `@stash/web` typecheck passed. `@stash/web` tests: 200 files, 1446 passed, 4 skipped.

## Cycle 2: kept

- Route: `/api/facets?q=…`, 17.34 / 18.97 → 7.28 / 7.82 (−58%, rerun `c2b`). `/search?q=…` went from 11.6 to 9.67.
  Bodies are identical.
- Profile: the `\p{M}` regex in `fold()` took 30% of samples. `facets()` calls `passes()` up to seven times
  per row, and each call rebuilt and folded the row's search text.
- Change: `haystack()` keeps the folded text in a `WeakMap` keyed by the summary object. Library summaries
  live for the whole process, so after the first request each row is folded once per process.
- First run `c2` read every API route about 0.7 ms slower, including routes that never call `haystack`, while
  the load average was about 6. On the rerun those routes were back within the A/A noise (±0.4 ms on routes
  under 1.3 ms).
- Checks: `@stash/web` typecheck passed. `@stash/web` tests: 200 files, 1446 passed, 4 skipped.

## Stop

The final run (`final`) has every route's p50 under 15 ms, so the loop stopped after cycle 2.
Two routes still have p95 at 15 ms or above: `/agent-log` at 17.48 (it renders up to 1000 telemetry rows,
about 750 KB of HTML) and `/search?q=…` at 16.91.
Small routes also read 30–45% lower than in `base-c`. Most of that change is machine load, not code:
compare the A/A spread above. Only `/agent-log`, `/api/facets?q=…` and `/search?q=…` changed because of this work.

## Confirmation on HEAD

| Run | Load (1 min) | `/agent-log` p50/p95 | `/search?q=…` p50/p95 | `/api/facets?q=…` p50/p95 | Routes with p50 ≥ 15 |
|---|---|---|---|---|---|
| `confirm-1` | 17–20 (another session's test run) | 28.45 / 40.71 | 18.44 / 23.17 | 13.25 / 15.95 | 5 pages |
| `confirm-2` | 20–22 | 22.7 / 33.13 | 18.1 / 21.05 | 10.78 / 12.05 | 5 pages |
| `confirm-3` | 5.3 | 12.43 / 18.75 | 9.76 / 11.07 | 5.99 / 6.64 | none |
| `confirm-4` | 5.1 | 12.16 / 17.76 | 9.05 / 10.6 | 6.07 / 6.63 | none |

Below load 6, every route stays under 15 ms p50 in three runs (`final`, `confirm-3`, `confirm-4`). Under load
above 15, pages slow together, including pages that neither change touches (`/`, `/b/[user board]`, `/search`).

The 10% regression gate was judged against the A/A noise floor. After cycle 2, `c2b` against `c1` showed +20–43% on
about ten routes under 1.3 ms. Those are moves of 0.1–0.4 ms on handlers that never call `haystack`. The two
same-build A/A runs moved such routes by up to 1.4 ms (35%).

The four runs of the original code (`base-a` to `base-d`) put `/agent-log` at 26.78–29.66 p50 and
`/api/facets?q=…` at 18.92–19.42.

## Page-load loop (browser LCP)

Loop Library #003, "sub-50 ms page-load". Finish line: every page's LCP p50 under 50 ms. Method:
`bench.mjs run --vitals`, five fresh headless Chromium loads per page, production build on localhost,
1440×900. The machine is shared, so load differed between runs; compare with care.

| Page (LCP ms) | base | c1 | c2 | c4 |
|---|---|---|---|---|
| `/inbox` | 484 | 252 | 136 | 200 |
| `/inspiration` | 288 | 172 | 60 | 84 |
| `/boards` | 80 | 112 | 136 | 68 |
| `/agent-log` | 176 | 156 | 156 | 180 |
| `/` | 112 | 112 | 108 | 248 (reverted) |
| `/b/[library board]` | 92 | 100 | 108 | 224 (reverted) |

- `c1`, kept: `(workspace_id, item_id)` indexes on `saves` and `makes`. `/api/inbox` p50 111 → 32 ms (count)
  and 157 → 73 ms (list).
- `c2`, kept: `/api/inbox?count=1` for the nav (31 → 3 ms), and `/inbox` and `/inspiration` rendered with their data.
- `c4`, partly kept: eager board covers kept; eager card posters made the grid pages paint later and were reverted.

**Stopped short of the finish line.** Pages already under 50 ms: the three `connect-*`, `/i/[library item]`,
`/motion` and `/new`. The others wait on images, on data the browser fetches after about 750 KB of script, or
on server work (`/inbox` ranks suggestions for 100 entries). `/canvas/[canvasId]` loads about 3 MB of
script and a sync session. Reaching 50 ms needs smaller shared script and server-rendered data per page.
