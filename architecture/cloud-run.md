# Cloud run: one coordinator, many workers

Use this when Claude cloud sessions build in parallel. The owner authorised it on 2026-12-23. For these
sessions it replaces the model routing table: Claude writes the UI code and a separate Claude agent reviews it.

## Roles

| Role | Model | Does |
|---|---|---|
| Coordinator | Opus 5.6, medium effort | Tracks the areas, reviews each PR, lands it with `land`, briefs fixes. Writes no feature code. |
| Worker | Opus 5.6 with Workflow fan-outs | Owns one area, one branch and one PR at a time. Leaves merging to the coordinator. |
| Local lead | The operator's machine | Checks screens against the private library, handles releases. |

Nobody in the cloud deploys, uses live data or opens connectors.

## Areas

Paths are relative to `apps/web/src`. A worker edits its own paths and the matching tests.

| Area | Branch | Owns |
|---|---|---|
| library | `feat/ui-library` | `library/`, `app/(library)/`, `inspo/`, `inspiration/`, `tray/` |
| agent | `feat/ui-agent` | `agent-ui/`, `app/(library)/(browse)/{agent-log,connect-*}/` |
| canvas | `feat/ui-canvas` | `canvas/`, `maker-canvas/` |
| site | `feat/ui-site` | `maker/site/`, `maker/web-refs/` |
| media | `feat/ui-media` | `maker/clip/`, `maker/motion/`, `maker/storyboard/` |
| panels | `feat/ui-panels` | `maker/panels/`, `maker/brand/`, `maker/app/`, `maker/campaign/`, files directly in `maker/` |
| cards | `feat/ui-cards` | `kinds/`, `genui/` |

`ui/`, `app/globals.css`, `lib/cn.ts`, `packages/*` and `tools/*` are shared. When an area needs a change there, send it
as its own small PR first, named `feat/ui-shared-<topic>`, and say so in the report. The exceptions are the two
shared records below.

## What each screen should become

Few buttons, minimal text, everything fits, calm velvety black. Follow [the design system](design-tokens.md).
The finished examples are the bottom bar and one box (`library/`), the agent panel (`agent-ui/`) and the item page.

- Keep one primary action visible. Put the rest in one menu. Icon buttons carry an instant hint through `IconButton`.
- Cut helper sentences, repeated titles and labels that restate the control. Keep errors, costs and rights notes.
- Keep every feature reachable, along with its test ID, handler, keyboard path and accessible name.
- Nothing scrolls sideways at 390 px. Rows of choices scroll inside their own line.
- Never draw SVG or placeholder art. Use Lucide icons and existing assets.
- Keep document values on the canvas and in exports unchanged.
- Bring the area's drift count to zero, or list in the PR each count that has to stay and why.

## Shared records

- `apps/web/test/ui/baseline.json`: never merge by hand. After merging `origin/main`, take main's copy with
  `git checkout origin/main -- apps/web/test/ui/baseline.json`, then run `node tools/ui-baseline.mjs`.
- `packages/agent/src/app-guide.ts`: change only the lines for controls you moved or renamed. Run its test and
  `apps/web/test/agent-ui/guide-coverage.test.tsx`.

## Worker steps

1. `export PATH="/opt/node24/bin:$PATH"`, then `cloud-prep --wait` or `pnpm install --frozen-lockfile`.
2. Map the area with a read-only fan-out: each screen, its actions, its text, its tests. Build with one writer per file.
3. Open changed screens in a browser with sample data at 1440 and 390 px where the machine allows. Keep screenshots
   out of Git. Say plainly which screens nobody has seen.
4. Have a separate agent try to refute the diff: lost actions, broken focus, wrong contrast, missing test IDs.
5. Run the type check and the area's tests plus `test/ui`. Merge `origin/main`, refresh the baseline, push.
6. `land --pr` with a ready PR. Drafts skip CI and cannot land. If a PR would pass about 1,500 changed lines, split it
   and open the parts in order.

## Landing

1. Read the full diff at its head commit. Check that no action was lost, tests were not weakened and only owned
   files changed. Send all findings to the worker in one message.
2. Check out the branch at the reviewed commit and run `land` with a long timeout. It waits for CI, then squash-merges.
   Any new commit needs another look first.
3. Exit 1 means nothing merged: read the reason, fix it or send it back. Exit 3 means it merged but the follow-up
   failed: never run it again.
4. Land each PR as soon as it is ready. After each merge check that `main` stays green before the next one lands.
   Fix a red `main` before anything else.
5. When every area is in, start one fresh review of the whole app for consistency and land its fixes the same way.
