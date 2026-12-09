# SOP: verification

Before every commit:
```sh
pnpm -r typecheck
pnpm -r test
```
Before a hand-off or merge:
```sh
pnpm why yjs                        # only yjs@13.6.33
STASH_AUTH_MODE=open pnpm --filter @stash/web build  # zero warnings
STASH_AUTH_MODE=open pnpm dev                        # then:
curl -s localhost:5330/ | grep 'name="design-source"'
agent-browser                       # screenshots at 1440 and 390 vs capture/screens/*
```
- Tests fail loudly. Never skip on missing data; throw with the reason.
- A non-trivial diff gets a second-model review before merge (machine rule).
- Never stage `capture/`, `data/*.db*` or media. Never push.
