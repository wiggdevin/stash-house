# Project profile

Agents read this to know which rules apply. Update it when a trait changes.

- **Route:** existing
- **Stage:** shipped (a live service is in use)
- **Traits:**
  - `ui`: yes (`apps/web`, `apps/extension`)
  - `mac-app`: no
  - `client`: no
  - `deployed`: yes (releases belong to the local lead; no cloud session deploys)
  - `database`: yes (SQLite stores in `packages/data` and `apps/sync`)
  - `ai`: yes (`packages/agent` and generation providers)
  - `eval-heavy`: no
  - `sensitive`: yes (sign-in, membership and private libraries)
  - `unproven`: no
  - `multi-session`: yes (parallel cloud threads, one pull request each)
- **Work items:** specs arrive in the thread brief. There is no tracker in the repo.
- **Merging:** threads open ready pull requests and never merge. The landing coordinator merges.
