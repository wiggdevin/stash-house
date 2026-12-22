# Stage scene contracts

Use when changing `@stash/scene`: the scene document, the clock, the evaluator, checks, edits or the AR export.
Code is the source (`packages/scene/src`); this note holds the rules that code must keep.

## Frames and units

- Card frame: metres, Y up, +Z toward the viewer, origin at the card centre. Quaternions `xyzw`, matrices column-major.
- Blender sees `(x, y, z) → (x, −z, y)`; the USDZ comes back Y up, `metersPerUnit 1`, 24 time codes per second.

## One clock

- The storyboard owns order, titles, captions and durations. The scene owns action: `beats[shotId]`, times as `u` in 0..1.
- `buildTimeline` refuses an empty storyboard, more than 24 shots, more than 60 s and duplicate ids.
  Intervals are half-open except the last. A deleted shot's beat is kept as an orphan and returns with the shot.
- A beat without a key at 0 starts from the previous end pose. A blank shot holds that pose and is flagged.
- Bake and export sample at 24 fps with an explicit final sample; the exported length rounds up to whole frames.
  Frame index equals bake index. `evaluate(input, t)` is pure and the only pose source for the preview, checks and export.

## Revisions and edits

- `revision` is the sha256 of canonical JSON of the evaluator profile, the scene, the storyboard snapshot and the
  profiles of the assets the scene uses. Bump `EVAL_PROFILE` when evaluation changes. Results carry their revision.
- Every change is a batch of typed `EditOp`s through `applyOps(input, ops, expectedRevision)`:
  a stale revision is a conflict, any bad op or an invalid final scene refuses the whole batch (≤ 256 ops),
  and the result carries an exact inverse for undo. Duplicating a shot is a new storyboard shot plus `cloneBeat`.
- `parseScene` gives readable, pathed errors and enforces `LIMITS`, including 200 KB serialized.

## Checks

- `check(input, evidence?)` returns `SceneIssue`s with `severity` and `confidence`:
  `confirmed` (geometry proves it), `possible` (boxes suggest it) or `unverified` (needs render evidence: colours,
  rendered text, visible fraction). Never report an unverified issue as a failure.
- Issue ids are stable (`rule:shot:index`). A `fix` exists only where applying it cannot make things worse;
  apply it with the issue's revision.
- Passing-through uses oriented boxes (posed joint boxes for rigs), not meshes. Upright checks need `profile.up`.

## GLB input

- `@stash/scene/glb` is pure and treats every file as hostile: GLB 2 only, one embedded buffer, no URIs, no Draco,
  no sparse accessors, bounded counts and texture sizes, no SVG images, cycle-free nodes. It never throws on bad bytes.
- Rig detection matches names, then structure. Feet and hands are calibrated from the rest pose.

## Export (Node only)

- `@stash/scene/export` runs one fixed Blender script with absolute tool paths from options or
  `STASH_BLENDER_PATH` / `STASH_USDCHECKER_PATH`, a scrubbed environment, a private job folder, a timeout and
  cancellation. No tool means `{status: "needs-blender"}`, not an error.
- The package passes `usdchecker --arkit` and is read back: evaluator vs USDZ must agree to 0.1 mm.
- Hidden members get scale 0.001 in the export only. Pictures are skipped and reported.
- `card.json` and `beats.json` have no version field. `continuity.json` refuses issues from another revision.

## Tests

- `pnpm --filter @stash/scene test`. The Blender proof skips with a stated reason when the tools are absent;
  run it wherever Blender is installed. Core and `glb` sources may import only each other and `zod` (`purity.test.ts`).
