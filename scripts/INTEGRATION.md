# First wave integration (#3–#11)

Branch `integ/wave1`, cut from `origin/main` at `c6e5dcf`. Each PR head was merged with
`git merge --no-ff` in landing order. The merge commits carry conventional messages; their
trees are the ones `git merge` produced.

| Order | PR | Branch | Head merged | Merge commit |
|---|---|---|---|---|
| 1 | #11 | claude/project-thread-n8ixpn | a50beea5996618f5d92fd838f8448b08a9d42553 | 8b9d014 |
| 2 | #6 | claude/project-thread-wdotrn | 49f547ddd97b5804b057cc22692f487319041fbd | 102dfe8 |
| 3 | #5 | claude/project-thread-3ffh4q | 6964a009a23752cc6dad799e66eb8d420b31864e | 3742aa3 |
| 4 | #7 | claude/project-thread-3w17eq | e7ee25dec9d629a6ce30bb40284cfa044a4ac736 | a1c4c6c |
| 5 | #4 | claude/project-thread-w5xzfl | 9ea08769e8513d7a86bc4bed1d3b5b40e363e196 | 5178c65 |
| 6 | #10 | claude/project-thread-8y1y60 | 30681d85855b6688695b1f7364b16a59439f1833 | 94aa88e |
| 7 | #8 | claude/project-thread-0wg9io | 3d89a65cfa595d655a47f4b0c495713307817aed | 1f7b777 |
| 8 | #9 | claude/project-thread-cjot9g | a1b7a0994e0d9c5c49aa749737c6cb39a834e230 | 370db5d |
| 9 | #3 | t3/research-visual-results-ui | 1f05d2c3374d8c794c8ea9eb9c744b5e0fe4cf8c | fedacf8 |

#8 moved after the first merge. Its new head `01dbb2e5`, which changes only
`client-bridge-verify.test.tsx`, was merged on top as `0c94ee1`.

## Split: the navigation verifier moves to its own PR

Branch `integ/wave1-split` is cut from `integ/wave1` at `726a8b3`. The client-side
navigation verifier from #8 and the integrator rounds on it did not converge in review, so it
moves to its own draft PR, "feat(agent-ui): verify navigation before acknowledging (split
from #13)". That PR's branch `feat/agent-bridge-verify` points at `726a8b3`. The
"Integrator changes" bullets below about the bridge's navigation, discard, person-input,
quiet-window and redirect handling describe that branch, not this one.

On this branch `apps/web/src/agent-ui/client-bridge-ui.tsx` returns to main's logic
(`bd04405`). A navigation is acknowledged once `router.push` has run and the address or
revision has had a moment to change. `apply_filters`, `open_item` and `close_modal` act as
on main. The bridge does not wrap the history API or `fetch` and does not listen for the
person's keys, presses or popstates. It does not discard or replace a navigation.

Kept in the bridge, because the rest of the wave needs it:

- The executor takes the store's `ClientCommandMeta`. It sends each ack to the run's
  workspace (`meta.base`, from `41eb349`), not to the workspace the tab has moved to.
- A refuser posts the store's refusals (`expired`, `displaced`, `workspace_mismatch`,
  `unavailable`) as negative acks with that reason. The store calls it.
- The bridge runs the store's `clientCommandRefusal` again before acting. That check covers
  the canvas-less refusal.
- A stopped or ended run's command sends no ack, because the server has settled it.
- `navigate` resolves its target in the run's workspace. A `/w/<id>` for another workspace
  fails as `workspace_mismatch`. A route handler (`/api`, `/media`, `/export`, ...) fails as
  `invalid_href`, because loading it would unload the tab.
- A failure ack carries a top-level reason from `CLIENT_ACK_BROWSER_REASONS`: `invalid_href`,
  `no_handler`, `handler_timeout`, `preview_*`, `unavailable`, `expired` or `client_error`.
  Only an explicit `ok: true` from a view counts as success.
- The ack body stays within the route's limits.
- A delegated handler gets no more time than the deadline leaves, and a reply past the
  deadline fails as `expired`.

Server, schema and agent:

- These stay unchanged: `client-bridge.ts`, the client-ack route, the ack statuses,
  origin, deadline and the store's refusals. The simple client works with them.
- `navigation_mismatch`, `filters_mismatch`, `item_not_open`, `modal_still_open`,
  `superseded` and `redirected` stay in `CLIENT_ACK_BROWSER_REASONS`, along with the agent's
  `redirected` hint. They are unused here but harmless, and the verifier PR needs no schema
  change.
- The `ui_command` description and the schema and client-ack comments no longer promise
  verification.

Tests:

- `client-bridge-verify.test.tsx` is removed.
- Its describes that do not depend on the verifier move to `client-bridge-acks-ui.test.tsx`.
  They cover delegated failures and timeouts, ack wire safety, the store's refusals and the
  round trip through the server bridge.
- Five of the moved cases needed the verifier: a stop that discards a pushed navigation
  (×2), a stop during a saved-filter lookup, an unverified navigation and a superseded
  navigation. They are dropped.
- The wire-safety case now uses an off-site href (`invalid_href`) in place of a missed
  navigation.
- `fake-next.ts` stays, because the moved tests use its router stand-in.

What goes with the verifier:

- A Stop no longer discards a navigation the run already pushed.
- A success that arrives after the deadline is still sent, and the server answers `stale`.
- Navigation commands are not ordered against each other.
- A navigation that redirects, or that the person replaces, is reported as `ok`.

## Conflict resolutions

None. All nine merges applied cleanly. No file needed a hand resolution, and the merged
tree typechecked and passed `tools/check-public.sh` before any integrator change.

## Integrator changes after the merges

Each change is its own commit on top of `fedacf8`, with a regression test where it fixes
behaviour:

- Regression tests for review findings: the offline Undo of a hand-set size across a
  membership change (sync), and research_web plus save_web_asset through the real route (agent).
- Upload cleanup keeps the original error when an upload cannot be removed (web).
- A run ended by a server restart is counted as killed in telemetry (data).
- A patch that replaces an item's media drops its recorded content hash (data).
- `NODE_ITEM_BINDINGS` is exported from `@stash/doc` and read by agent undo (doc).
- Research results in the agent UI are read with the shared result schema (agent-ui).
- The deprecated `recordAgentChange` is removed (api).
- `architecture/agent-research.md` describes the research route.
- The #11 review findings on a50beea (B1, B2, B3, W1, W2 and the schema NIT), each with a
  regression test in packages/data and packages/schema.
- The #9 review findings on a1b7a09 (B2, W1, W2, W3 and the NITs) in the agent integration
  harness. The sync fixture now exports `FIXTURE_PORTS`, which the harness port check reads.
- `canvasDbPath`'s test (from #11) assumed `STASH_DATA_HOME` was set; it now resolves the
  default data home the way `canvasDbPath` does.
- `file-drop-sync-n1a` (library-only) already failed on `main`. It now checks the
  refused-update close by its reason. The Hocuspocus 4.9 provider reports an in-band close
  with code 1000 whatever the server's code, and the canvas client reads only the reason.
- The review of 6fa1183 (four warnings), each with a regression test: recovery records a
  restarted run as `killed / server_restart`; undo puts a board or kit membership back only
  on the parent board or items it had (new optional `parentBoards` and `memberItems`); conflict
  ids for long composite keys are bounded to 400 characters with a hash; a failed quota
  release during extension save cleanup no longer replaces the original error. The upload
  cleanup helper is shared in `apps/web/src/lib/cleanup.ts`.
- Browser check of #13 (`integ/wave1-browser`, cherry-picked): in Chromium, Next's React 19
  restore commits inside its own popstate listener, before the bridge's, so close_modal acked
  `expired` although the modal closed. The bridge now takes in that popstate first.
- The bridge fails a command as soon as the person's own navigation lands in place of its
  push (`superseded`, `push: "dropped"`) instead of waiting out the ~6 s verify time. A push
  Next commits elsewhere without a navigation of the person's still waits (but see the review
  of 97cc558 for server redirects).
- The review of 029034c (three warnings), each with a test that fails without the fix: the
  early failure counts only proof that the person replaced the push (a back or forward of
  theirs, or a request after their input to the address Next committed), so redirects keep
  the slow answer; expiry is checked first and is final; a kit or member made under an
  explicit id is guarded like a generated one (it has an item row). `main` at bd04405 (#14)
  is merged in.
- `tools/check.sh` runs the packages that lease the sync fixture's ports (packages/agent,
  apps/web, apps/sync) one after another, after the others run in parallel: under
  `pnpm -r test` they raced for ports 5540-5545 and the full-library check failed with
  "isolated test ports unavailable". `reserveTestPort` now waits 90 s instead of 30 s.
- The review of 97cc558 (four navigation warnings) and the Chromium recheck at 97cc558 (two
  more), each with a test that fails on 97cc558. Proof of the person's navigation is now only
  a trusted press that starts one: a primary click without modifiers on a same-origin link in
  this tab (Enter on a link sends one), or a GET form submit, bound to the first navigation request
  to that address after the push (the press may come before it). Bare keys, clicks on other
  controls, hotkeys and every script-dispatched event (the bridge's and the canvas's preview
  input) count for nothing, so such cases keep the slow answer. Expiry outranks a newer
  command. The person's back or forward drops a pending push as it starts, not when Next
  commits the restore.
- The review of 2d841a9 (three blockers, three warnings), each fix with a test that fails at
  2d841a9. The bridge never reports a success it cannot prove: a redirect or a rewrite is
  never `ok`. A push whose own page request the server redirects, once Next commits the page
  there, fails at once with the new reason `redirected` and the address it went to. The
  response is bound to the push that sent the request; two pushes to one address with both
  requests outstanding bind neither, and Next's replay of a redirected request (redirected
  again or not) stays bound to its push. A landed push whose page then commits another
  address before the check passes fails at once as `navigation_mismatch` with `drifted`; a
  commit at the same address changes nothing. Fragment and modal checks apply to every
  success. A key alone (Space) is no longer evidence of the person's navigation, and the
  test-only `__asPersonEvent` does nothing outside `NODE_ENV=test`.
- The review of 2fa60de (three blockers) and the Chromium run at 2fa60de ((g), (h)), each with a
  test that fails at 2fa60de. The invariant: the bridge only observes, and a command is `ok`
  only when its own push committed the page in a window nothing else touched. From the push
  until the ack, any navigation request the push did not make, any trusted link press or GET
  form submit, any trusted back or forward, and any commit at another address make the answer
  `ok: false`: `superseded` when the person's press or traversal is known, otherwise
  `navigation_mismatch` (with `drifted` once the push had landed). A commit after the person's
  navigation is theirs, never the push's, so their page at the push's address, or a modal or
  parameter it shows, cannot confirm the command. Every success goes through one helper,
  `succeed()`, which for a push checks that the push landed, the window is untouched and the
  page shows what was asked; `finish()` turns any success it did not make into a failure,
  and a test reads the bridge's source to list every success path and its proof. The bridge no
  longer discards its push when anything else happened in the window, so it cannot cancel a
  slower navigation of the person's (it still discards its own unlanded push on an untouched
  window, as before). After a match the bridge waits a quiet window (two animation frames and
  a macrotask, at most about 100 ms); a navigation that starts in it is waited for and answers
  `navigation_mismatch` with `drifted`. The landing must match the requested path and query
  exactly, ignoring only `_rsc` and parameter order. A redirect failure names the address the
  server sent the page to (`location`) apart from where the page is now (`actual`), and the
  agent hint says a repeat "may" be redirected the same way.
- Tests the invariant overrides: "requires every requested query value but tolerates
  parameters the page adds" now expects `navigation_mismatch` with `drifted` for a parameter
  the page adds after landing (decision (h)); the review's rewrite-link probe, where the person
  clicks a link that rewrites the address, now answers `superseded` instead of
  `navigation_mismatch`, because the person's press is known.
- Follow-up to the review of 2fa60de: a navigation of the person's that sends no request (a
  hotkey to a page Next has cached) is now covered by counting the person's input itself. Any
  trusted key other than a modifier alone (Shift, Control, Alt, Meta, CapsLock and the like),
  outside a text field, select or contenteditable, and any trusted primary pointerdown or click
  outside the agent panel, in the push's window, mean the push is never `ok` and is never
  discarded: Next decides. A commit after such input is not credited to the push; the answer is
  `superseded` when a navigation followed, otherwise `navigation_mismatch` (or the command's
  own failure, such as `expired`), with `mayStillLand` when the push is still pending. Typing in
  a text field, including the agent panel's input, changes nothing. False failures are the
  accepted cost. Tests this overrides: the Copy-image rows of "a failed query-only … is still
  discarded" and "a click on a heading … is still discarded" now expect the push kept
  (`mayStillLand`, no discard); "after a click on the page, a close discards a pending open"
  now expects the close to fail with `modal_still_open` and the expired open to be kept; and
  "(a) a click or key that starts no navigation" now expects `superseded`.
- What remains: input the browser does not report to the page (a browser shortcut other than Back or Forward, a
  navigation started from devtools or another tab's script) is still unseen. Such a navigation
  that sends no request can be credited to the push or discarded with it.
- Known follow-up (review of 2d841a9, warning 4): after the person's back drops a push at
  once, Next's restore is still pending, and the bridge keeps it as the next commit's cause.
  Repro: /b/a, then /b/b, restore delay 400 ms; push /b/x with 1,200 ms latency; go back; as
  the first ack arrives, navigate to /b/a with a 40 ms router and a 260 ms budget. Next shows
  /b/a, but the bridge answers `navigation_mismatch` with the push `discarded` and makes one
  discard write. Waiting for the restore first, or pushing /b/c, succeeds. Fix: retire the
  pending restore when a newer navigation replaces it, or hold a same-address follow-up until
  the restore commits. Left out because it changes restore bookkeeping beyond this review's
  scope; it is a false failure, not a false success.
