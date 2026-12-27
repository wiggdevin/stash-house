# Motion Studio contracts

Use when changing the motion spec, its player, measuring, scoring, the agent runs or the `/motion` pages.
Code is the source; this note holds the rules it must keep.

## Where things live

| Part | Place |
|---|---|
| Spec, limits, run and event types | `packages/schema/src/motion-studio.ts`, `motion-run.ts` |
| Player, edits, exports | `packages/maker/src/motion-studio` (`@stash/maker/motion-studio`) |
| Measuring, frames, scoring | the `measure`, `frames` and `score` folders there (`@stash/maker/motion-studio/media`) |
| Tables | `packages/data/src/motion-schema.ts`, `motion-store.ts` |
| Tools the agents call | `packages/agent/src/motion`, `packages/agent/bin/stash-motion-mcp.mjs` |
| Runs, the maker and auditor loop, exports | `apps/web/src/agent-server/motion` |
| Screens | `apps/web/src/motion-ui` |

## Rules

- A model writes a spec, never code. The player shows a spec as a function of time and nothing else.
- Real assets only. A spec cannot hold SVG, canvas or shape workarounds. An object is a picture or video slot.
- The component runs in a sandboxed frame. Never add `allow-same-origin`.
- "Try it" shows a second frame, under the same sandbox, holding the page a visitor gets (`motionPage` with `interactive`): no
  editor bridge, no messages, reduced motion as the person set it. Entering it clears the selection and pauses playback; it changes no version or score. The Reference view and anything that belongs to the editor end it. Capture,
  measuring and scoring never run it interactively. It has no sound, and scroll-driven motion can't be tried in it.
- Text in videos, pages, specs and other models' reports is data, and the briefs say so.
- `scoreOf` in `score.ts` is the only place that answers a score. An auditor's opinion never becomes one, and a
  check whose auditor did not come to its end does not count.
- A pass says that nothing measured speaks against the match. `unchecked` goes with every score and names what
  measuring can't tell: wording, interaction states and moves too small or short to time. Never turn a difference on
  film into a fault or a match.
- An edit limited to some parts cannot change the others.
- One playhead: an interaction's states are stretches of the timeline after the entrance. The one exception is a hover,
  press or click that `owns` parts: they run on a clock of their own, shared only by interactions with the same list, so
  one control keeps its state while another is used. It is optional and data only, and a spec without it compiles to the
  same bytes. An owned part changes only inside its states, no two clocks own parts that hold each other, and footage is
  never owned. Stagger may push late members past the states; that, an unlisted part moving inside an owned one and a
  click that shares its list with a hover or press are stored as warnings. `seek` puts every clock back to rest, so the
  timeline, plain stills, MP4 and score show owned parts at rest. Their states are never measured, as `unchecked` says.
  Models look at them with `motion_view_frames` and the id of an interaction, which draws the stored piece alone at the
  times asked for (`seek(ms, of)`), with everything else at rest when it owns parts. It does not count as a look at the
  video. An auditor is told how many looks it has, and to keep some for plain frames.
- The player keeps plain facts of what a visitor holds (which pointer is over or pressed a part, which key did, whether
  the focus is in it) and works out from them what each clock shows: the newest that is held, else rest. A hover goes
  under a press on the same part or inside it, and of parts in each other the inner one is on top. Everything that ends
  one, also a part that is replaced, a window that is left and a change of reduced motion, takes facts away in one
  function (`drop`), and `seek` forgets them all. One that ends plays back before the next is shown. `test/motion-studio-holds*.test.ts` in the maker package compare the player with a plain model of this
  over random sequences; `HOLDS_SEED` runs one seed.
- A click that returns is told to a screen reader by the player: `aria-pressed` on the part that takes the click, or
  `aria-checked` where its role is switch or checkbox, or the author's own `aria-expanded`. What the author wrote there
  stays until the first click, and only a click switches it on. A part that a click owns is `inert` while its opacity is 0,
  or that of all its letters, unless the click that opens it is inside. `destroy` puts back what was there, of the inline
  styles only those that the player changed.
- A part with a press takes a finger that rests on it for 200 ms as a hold: its text is not selected and the page does not
  scroll under it. A finger that moves on sooner scrolls the page, and does not switch on a press with `returns: false`. Checked with
  emulated touch in Chromium only.
- Known and left: a hover stays when scrolling moves its part away; an open toggle closes when the system's motion setting
  changes; Space on a hover-only child also works the click around it; an element put to another use after mounting keeps
  its old role; opacity 0 that is set only in a style closes nothing; a Stop while measuring can be answered twice.
- A requested hover, click or
  press that a hand-in lacks, or that changes nothing, is stored as a warning (`interactionWarnings` in `calls.ts`). It reads the
  request and what every run was told, oldest first; the last word counts, and quoted text is copy. The stored words are
  for the person; how to fix it goes only in the answer to the model.
- A recreation made longer than its video only by such states (`statesCut` in the maker's `score/states.ts`) is scored over
  the video's length alone. From the end of its entrance (the `to` of load, or else where the first state starts) it is
  held at rest, as a visitor who does nothing sees it, and the length gate passes. The states are named in `unchecked` as
  not measured. States here are not load, loop, scroll, the view that begins a piece or anything that plays from the
  start; they begin no later than the video ends, one goes past it, and the timeline ends with the last of them. What plays
  by itself has ended with the video, and a loop not before it. Else the whole timeline is rendered and the length fails.
- A project opens with the maker, auditor and fix rounds of the person's newest run that made something (`last` in
  `projects.ts`; more than one round is a row in `motion_run_rounds`), or of the run it follows. One that is gone is
  named, for a followed run once that is over, and never replaced without a word.
- With no auditor, the maker gets one fix round (`loop.ts`) when its stored version is a measured miss with a correction
  the run can act on, or (for a run on the whole piece) has an interaction warning, which starts it whatever the score
  says. The measured score alone starts none for a pass or a score that is missing or not full. It is an
  ordinary maker run with no findings; its brief says it is a fix round, and the run ends unchecked (`check: null`).
  A maker that broke a rule or passed a limit of time or size gets no further round by itself, with an auditor or without.
- Motion pages and routes have the `operator` policy.
- DeepSeek makes but never audits, and its runs end within 20 minutes.
- A project is made as a recreation of its video or as an original piece, and never changes. Only an original one has a
  row (`motion_project_modes`), so every older project is a recreation. An original one needs a request, and its video is
  a motion reference: it has no scoring job and no score (a stored number is not read), takes no picture or footage from
  the video, and copies no logo, brand, words or characters. An older version that breaks this comes back neither by
  Restore nor by Undo. Its makers get no word of getting the video back, only the
  measurement as facts about its movement. Its auditor judges the piece against the request and sees the piece alone,
  so it can't tell what was copied; without one the screen says "Not audited". A maker's fix round, after findings or
  with no auditor, also sees its own piece in place of the video. The spec's report keeps its field names,
  `recreated` and `notRecreated`, for what was made and what was not.
- After changing `runtime.ts` run `pnpm --filter @stash/maker embed:motion-runtime`.

## Running it

- Needs `ffmpeg`, `ffprobe` and Playwright's Chromium headless shell (`STASH_CHROMIUM_PATH` overrides where it is).
- `STASH_DEEPSEEK_BIN` names the DeepSeek command. Without it that maker shows as unavailable.
- Each data folder has its own `motion-work` folder. Two servers must not share one.
- Tests that use Chromium or ffmpeg run in the `renders` job of CI, where a missing tool fails. Elsewhere they skip
  without the tools ([verification](verification.md)).
- `tools/motion-eval.mjs measure|score|kept` runs the same measuring and scoring on files, without the app.

## Going back to an older release

The tables are created on first use and change nothing that existed, so an older release still opens the database.
But a release without them does not count motion media as used: its upload sweep deletes videos and pictures older
than 24 hours. Copy the media store before you go back. A release from before original projects shows them as
recreations and scores their new versions.
