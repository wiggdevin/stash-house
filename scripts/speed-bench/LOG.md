# Speed loop log

Metric and method: [README.md](README.md). Each cycle reruns the full bench on a fresh snapshot copy
with a fresh production build. Times are server TTFB in milliseconds (p50 / p95 over 30 hits).

## Cycle 0: baseline

Misses at p50: `/agent-log` 33.04 / 51.8 and `/api/facets?q=…` 19.45 / 19.99.
Near the line: `/search?q=…` 12.76 / 15.45, `/b/[user board]` 11.75 / 14.25 and `/` 11.15 / 13.9.
