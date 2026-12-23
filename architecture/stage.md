# Stage scene contracts

Use when changing `@stash/scene`: the scene document, the clock, the evaluator, checks, edits or the AR export.
Code is the source (`packages/scene/src`); this note holds the rules that code must keep.

## Frames and units

- Card frame: metres, Y up, +Z toward the viewer, origin at the card centre. Quaternions `xyzw`, matrices column-major.
- Blender sees `(x, y, z) → (x, −z, y)`; the USDZ comes back Y up, `metersPerUnit 1`, 24 time codes per second.
- Member frame: after `modelToMember`, bottom centre at the origin, +Y up, +Z facing; model units until the fit scale
  (`heightM / nativeHeight`) makes metres. `supportPoints` and `bounds` live here, parented to the member root.
- Joint poses (`restLocal`, `jointLocal`, clip samples) are relative to the parent rig joint, with non-joint ancestors
  folded in, in model units scaled by the parent's accumulated scale.
- Hand sockets hang off the hand joint in a canonical forearm frame: +Y from the hand toward the elbow,
  +X = bend × Y, +Z = X × Y; position in model units times the hand's accumulated scale. The evaluator then applies
  only the fit scale, so a centimetre rig and a metre rig of the same figure hold things in the same place.

## One snapshot

- `buildSnapshot({scene, shots, assets?, motion?})` is the only way in. It normalises numbers onto the stored grid
  before it validates anything (arrays read by index, holes included), refuses reserved keys (`__proto__`,
  `constructor`, `prototype`) anywhere, checks the storyboard shots strictly, refuses malformed or mismatched profiles
  and clip samples the scene uses, computes the revision and returns a deeply frozen `Snapshot` that shares nothing
  with its input. Every accepted input rebuilds to the same snapshot from its serialised form.
- Two asset maps: `assets` and `motion` hold only what the scene uses now; they are what evaluation, checks, export
  and the revision see. `catalog` also keeps every valid supplied entry the scene does not use (invalid unused ones
  are ignored), so an edit that removes the last member of an asset can be undone to the same revision. `evaluate`, `bake`, `check`, `applyOps`,
  `planExport` and `exportStage` accept only a snapshot it made (`assertSnapshot`); anything else is a `TypeError`.
- `snapshot.sceneJson` is the stored form: store exactly those bytes. The 200 KB limit measures them
  (`snapshot.sceneBytes`, UTF-8), not some other serialisation.
- Numbers are stored rounded to 1e-9; times (`u`, `from`, `to`, `at`) to the 1e-6 grid. The stored value is the one
  hashed and evaluated. Keys that collapse to one time after rounding are refused.
- Ids that come from outside mirror `packages/schema` limits (`EXTERNAL_IDS`): make id `m_` + 32 hex, shot ids
  ≤ 100 characters, item ids ≤ 200, titles ≤ 200, captions ≤ 300, shots 0.5–15 s. They are copied, not imported,
  so the package stays dependency-free; change both together. Member ids stay strict: `[A-Za-z0-9_-]{1,64}`.

## One clock

- The storyboard owns order, titles, captions and durations. The scene owns action: `beats[shotId]`, times as `u` in 0..1.
- `buildTimeline` refuses an empty storyboard, more than 24 shots, more than 60 s and duplicate ids.
  A deleted shot's beat is kept as an orphan and returns with the shot.
- Queries land on the same 1e-6 grid. Intervals are half-open (`from ≤ u < to`) except at the end of the last shot.
  Every instant has two sides: `evaluate(input, t, "in")` (default) is what starts at `t`, `"out"` is what ends there.
  At a shot boundary the out side is the end of the previous shot.
- One clock (`timeline.ts`): every show time is read once as its nearest tick, `tickOf(t)`, 24,000 a second (1,000 a
  frame), and times are compared only as ticks, exactly. The evaluator (clip starts and ends, STEP keys, shows and
  hides, holds, which root keys a move or hold starts from, how far a hold carries), the export plan, clip intake and
  the read-back all read the same tick; there is no tolerance anywhere else. Two events less than half a tick apart
  are the same instant, and an event shorter than a tick collapses: a show and hide inside one tick never shows, a
  hold of under a tick holds for that one tick, and a root key inside a hold's or release's first tick belongs to it.
  A span that collapses still owns its one tick, so what it does there is not lost. The before sample of a jump is
  the tick before it (1/1000 frame early) and plays the jump's out side. Keys at u=0 and u=1 are the shot's ends.
- One table of samples (`ExportPlan.samples`, `{tick, code}`): every whole frame, the end, and both sides of every
  jump, in order. The bake is indexed by it, the exporter keys at its codes (`ExportData.codes`, data version 2), and
  the read-back works the same table out again from the snapshot and refuses a package whose samples differ.
- A beat without a key at 0 starts from the previous end pose. A blank shot carries over the whole last solved pose,
  joints included, and is flagged.
- Bake and export sample at 24 fps with an explicit final sample; the exported length rounds up to whole frames.
  Frame index equals bake index. `evaluate` is pure and the only pose source for the preview, checks and export.
  An accepted snapshot never makes `evaluate` throw: unresolvable dependencies are refused when the snapshot is built.

## Moves, holds and blending

- Per member at a time: at most one base move (`idle`, `walk` or `clip`) plus one overlay per hand (`reach`, `wave`).
  Anything else overlapping is refused. A clip with no usable samples never stops another move from playing.
- Clip and overlay edges blend over 0.15 s, shortened to a third of a short move. An overlay blends from the arm
  underneath (the clip's arm if a clip plays) and back to it.
- Holds: one thing per hand, never your own handover, never a reach for something you hold. A hold's `offset` is
  required unless it is a handover, where the receiver takes the object exactly as the giver holds it (offset derived
  from the giver's world pose). At a release the object stays where the outgoing hold left it.
- Waiting cycles (a reach toward an object held by someone who reaches back) are refused with the chain named.
- A reach out of range reports the real leftover distance, too far (`shortM`) and too close (the hand ends away from
  the goal), at both limits.

## Revisions and edits

- `revision` is the sha256 of canonical JSON of the evaluator profile (`EVAL_PROFILE`), the scene, the storyboard
  shots, the profiles of the used assets and their clip samples. Bump `EVAL_PROFILE` when evaluation changes.
  Joint sizes bumped it to `stash-stage-eval-7`. Before them a clip that sized a joint was refused, so a profile
  checked then lists that clip as refused and carries no samples for it: the same file now reads as a different
  profile (the clip plays). Read under the old profile it would play nothing where the file moves, so it must not pass
  for a current one. With the new profile every revision changes; at export the file is inspected again, its profile
  differs, and the export stops with `asset-mismatch` ("check the model again"). There is no compatibility code.
  Moves as staged bumped it to `stash-stage-eval-8`: a STEP key holds until its own time, a loop is judged closed on
  every joint (a second root, or motion outside the main root, too), and at the instant a loop repeats a frame reads
  the next pass. A clip with STEP keys now carries them in its samples, so its motion fingerprint changes too. A skin
  whose weights glTF does not allow is now refused at intake (see GLB input), and one whose weights do not add up to 1
  is skinned with them scaled to 1, as players and the exporter do.
  Everything without sizes is otherwise stored, evaluated and exported as before (only the revision differs).
  Results, reports and exports carry their revision.
- Every change is a batch of typed `EditOp`s through `applyOps(snapshot, ops, expectedRevision)`:
  a stale revision is a conflict, any bad op or an invalid final scene refuses the whole batch (≤ 256 ops),
  and the result is `{ok: true, snapshot, inverse}` with an exact inverse for undo.
  Duplicating a shot is a new storyboard shot plus `cloneBeat`.

## Clips

- `inspectGlb` samples every usable clip (more than one key, moving a joint of a skeleton that can play clips) once at 24 fps, honouring
  LINEAR, STEP and CUBICSPLINE, into `AssetMotion` (`ClipSamples` per clip, joints by name). `loops` means the first
  and last poses match within 1° and 1% of the model height, with root and pelvis (or anchor) travel compared by its
  height only (a clip that ends lower or higher does not loop). Clips past `maxClipSamples` are skipped with a note.
  STEP changes land within one 1/24 s sample. A `ready` figure ignores clip scale channels (with the note `clip "<id>"
  changes the size of a joint; a calibrated figure plays its clips without their size keys`); any other skeleton
  samples a joint's size like its turn and place (`ClipJoint.scale`, three numbers a frame, absent: the rest size).
- Samples are evaluation input beside the profile (`motion[digest]`), never in the scene, and part of the revision.
  Samples whose digest, fps, frame count or numbers do not match are refused when the snapshot is built; clip ids the
  profile does not list are dropped.
- A clip move plays at natural speed from its start: repeating if it loops, else holding the last pose until the move
  ends; its last sample is taken at the exact source end, so a STEP clip ends on its final key. No speed, trim or
  repeat fields. A clip is a base move, so it never overlaps a walk; waving or reaching arms are solved on top of it.
  Holds follow the clip-driven hand.
- Clips with morph (`weights`) channels are left out with a note: the stage cannot play mesh shape changes yet.
- Root travel inside a clip never moves the member: the pelvis keeps its rest horizontal position and the clip's height.
- A clip the asset does not have plays as if the move were absent and `check` reports `clip-unsupported`.
- While a clip drives the body (no walk), leg IK is off: feet follow the clip and are not pinned to the floor.
- Export plays clips from the evaluator's samples on a skeleton posed at the node rest the rig is calibrated on (see Export).

### Which skeletons play clips

Playing the model's own clips is a capability of its skeleton, separate from being a figure.

- A `ready` rig (a calibrated two-legged figure) plays clips as above. Nothing about it changed: the same
  fixtures bake the same motion (`skeleton-clips.test.ts` pins it).
- Any other skeleton the stage understands also plays its clips. The rig stays `detected`, with its reasons, and carries
  `rig.skeleton`: `{joints, anchor, unweighted?}`. Its joints are validated like a figure's: a tree (the skin may
  list a child before its parent; every pose walks the tree parent first), no uneven or mirrored scale, working bind
  matrices, a height, and unique names, because clips find joints by name. A joint with an empty or missing name is
  called `joint-<n>`, as everywhere else. The snapshot schema checks a stored skeleton again: hierarchy, unique
  names, the anchor, and a bind matrix that inverts (`joint "<name>" has a broken bind matrix`). Several roots are fine, and so are nodes that are not joints between two joints (folded into the joint
  locals). `rig.skeleton` is kept only when at least one clip can play. A skeleton with nothing to play keeps the
  profile, evaluation and export it had before.
- The anchor stands in for the pelvis. Only joints that move the mesh count: `unweighted` lists, ascending, the joints
  no vertex follows (a control root, a helper), and a branch with no weighted joint is ignored. Start from the root
  of the tree with the most weighted joints (the lowest index on a tie) and go down; the anchor is the first joint
  where two or more weighted branches split. If the path stops branching, it is the first weighted joint on the path,
  or the root. Without weights, or when no joint is weighted, every joint counts, which is the plain shape rule.
  The snapshot schema recomputes the anchor from `joints` and `unweighted`, so a stored profile cannot name another
  joint.
- `profile.clipIds` lists the clips that can play. `profile.refusedClips` lists every other clip as `{id, reason}`,
  with the reason in plain words. The schema refuses `clipIds` without a skeleton that can play them, a skeleton
  without `clipIds`, and an id in both lists. Reasons:
  - "the model has no skeleton to play it on"
  - "two joints of the skeleton share a name, so the clip cannot be matched to joints"
  - "the skeleton cannot be posed: …" (the first rig reason)
  - "it changes the shape of a mesh (morph weights), which the stage cannot play yet"
  - "it moves "<node>", which is not a joint of the skeleton"
  - "it has a single frame, so it never changes the pose"
  - "it moves no joint of the skeleton"
  - "it gives a joint a negative size (mirrors it), which the stage cannot play truthfully": at a key, or between
    CUBICSPLINE keys whose tangents swing the curve below zero, found at the curve's exact turning points (the roots
    of its derivative, a quadratic, per segment and axis), wherever they fall between the stage's frames. A mirrored
    joint would turn its faces inside out.
  - "it changes the size of a joint between the stage's frames (a swing of more than 5% that no frame shows), which
    the stage cannot play truthfully": a CUBICSPLINE size curve that, at its exact turning point or at a key between
    two 24 fps samples, reaches further than 5% of the joint's size on that axis (its rest or largest key) beyond both
    samples. A corner between frames (a fast ramp that starts between them) is drawn by those frames and is not a
    swing. Such a swing is refused, never dropped silently.
  - Kept, with a note: wherever else the file's size curve leaves the straight line the stage draws between two
    frames by more than 5% of that size (a LINEAR key between frames, a corner, or a CUBICSPLINE curve that only rises
    but bows away from the line), the clip plays and its notes say so ("changes the size of a joint faster than the
    stage's frames follow: between two frames it is more than 5% off the file's curve, which the stage joins with a
    straight line"). The gap is judged at every LINEAR key and, for CUBICSPLINE, at the exact extrema of the curve
    minus the line on every piece between neighbouring frames and keys. Results are cached per sampler and frame grid.
  - "it changes the size of a joint under a node that is stretched unevenly": a node between joints scaled unevenly
    (or mirrored) above a sized joint would take the size off the joint's own axes, which a bone cannot key.
  - A clip "changes the size" of a joint when its scale leaves the rest size by more than 1e-4 of it anywhere on the
    played curve: at its keys and, between CUBICSPLINE keys, at the exact turning points (4/27 of the key interval
    times the two tangents is only a quick first check). Only those joints get sizes; keys that hold the rest size
    within 1e-4 (exporter noise) are dropped, and a dropped channel does not count towards the clip's length. This
    applies only to skeletons that are not `ready`.
  - "all its keys fall at one instant, so it never changes the pose"
  - "it is too long: the model's clips together are over the sample budget". Clips that change no size are admitted
    first and size clips from the budget left, so new size clips never push out a clip that played before them;
    clips, refusals and notes stay in the file's order. The STEP keys a clip keeps beside its samples are charged to
    the same budget.
  - "it holds one pose for its whole length, so it never changes the pose". This one applies only to skeletons that
    are not `ready`. The judgment includes the STEP keys a clip keeps, so a clip whose only motion is a STEP pulse
    between two samples moves, and so does its stored form. Every turn stays within 1e-6 rad of its first sample, and no joint moves more than 1e-6 of the
    model height once the anchor's sideways travel is taken out. A clip that only slides the skeleton is therefore
    refused too. A `ready` figure still
    plays such a clip, as before, because breathing and IK move it anyway. `check`'s `clip-unsupported` message gives
    the reason.
- A skeleton's clip loops when its first and last poses, as the stage shows them (anchor travel taken out), agree for
  every joint, every root included: within 1 degree and 1% of the model height. A second root that ends somewhere
  else does not loop. Figures keep their own loop rule.
- The snapshot schema asks stored samples for a skeleton the same two questions: samples that never change the pose
  are refused (`clip "<id>" never changes the pose`), and so is a `loops` flag that the first and last poses do
  not support. Intake and the schema answer both with one function (`judgeSkeletonClip`) on the stored numbers:
  joints, height and samples are rounded to the 1e-9 grid first, so a clip sitting on a threshold gets the same
  answer from both, and whatever intake accepts the snapshot accepts. Bind matrices are checked as read on every
  skeleton. A skeleton is kept for clips only if its stored form holds too: every joint's size stays above zero and
  every bind matrix still inverts once rounded. Otherwise every clip is refused with that reason. A calibrated figure
  is judged on its matrices as read, as before. A joint whose size rounds to zero leaves no rig understood at all.
- On a skeleton the evaluator plays the clip and does nothing else. Every joint starts at rest. A joint the clip
  drives takes the clip's value at the clip's own speed (looping or holding its last pose), blended in and out over
  the same edges as a figure's clip. A joint the clip does not drive holds its rest value exactly. Between clip moves
  the skeleton rests.
- Joint sizes (`JointPose.size`, per axis, absent: the joint's rest size) follow the same timing, loop, hold and edge
  blend: linear between samples, blended from the rest size with the clip's weight. Joints compose as glTF does
  (parent × T × R × S, no scale compensation), so children inherit a size and a joint turned under an unevenly sized
  parent is sheared. A sized pose has no single scale per joint: `jointMatrices` composes it, and skinning, bounds,
  floor contact, foot sliding, `check` and the export all use those matrices. The loop and still rules compare sizes
  by ratio (1% for a loop, 1e-4 for still). A size of zero plays (a part grown from nothing). The package exports
  `jointMatrices`; the rigid paths (`globals`, `jointGlobals`) refuse a sized pose ("compose it with jointMatrices")
  rather than answer without its sizes.
- Travel: the member's path (`poses`) moves, turns and scales the whole skeleton as it moves any model. The clip's own
  sideways travel is taken out by moving every root joint so the anchor keeps its rest horizontal position in member
  axes. The clip's pose is blended with rest first, and the anchor's travel is taken out of the blended pose, so the
  anchor also stays put while a turning root blends in or out. The clip's height (a bob, a jump) and every turn play as they are. A running clip plus a path therefore gives
  legs that cycle while the member travels at the path's speed.
- Not promised for skeletons: no foot locking (paws slide whenever the path's speed differs from the clip's stride;
  `footSlideM(snapshot, memberId, feet, contacts)` measures it, in metres of horizontal world travel per contact
  interval and chosen foot, and corrects nothing; each interval must be two finite times, the first not after the
  second, or it throws, and it is clamped to the show, so sampling never runs past the last frame),
  no ground contact or floor snapping beyond the model's rest support points carried with the member (`check` does
  not measure the clip's steps or hops), no breathing, no leg or arm IK, no hands. Walk, wave, reach and holds stay
  figure-only, with their existing `cannot-animate` and `cannot-hold` reports.
- Export, read-back and budgets treat a skeleton exactly like a figure's rig: the same joint-frame budget, per-joint
  deltas keyed on the node rest, joint and skinned-shape read-back at the same tolerances.
  `skeleton-clips.proof.test.ts` exports a running four-legged animal and a two-root machine and gets `ok`, and it
  shows that a package with frozen legs is refused, including a 15 s show whose only move is a kick between two
  spread frames.
- Profiles saved before this (`EVAL_PROFILE` `stash-stage-eval-5`) have no `rig.skeleton` and list no clips on a
  `detected` model, so they still parse and play no clips there. Every revision changed with the new `EVAL_PROFILE`.
  At export, inspecting the file again gives a different profile, so an old profile is `asset-mismatch` ("check the
  model again"). A clip move on such a model is `missing-motion`, as before.
- The same holds for a `ready` figure's profile saved before `refusedClips` existed: inspecting the file again now
  adds `refusedClips` (and `unweighted` on skeletons), so export reports `asset-mismatch` until the model is
  checked again. Nothing has stored profiles yet, so there is no compatibility code. Inspect again after the new
  `EVAL_PROFILE`.

## Checks

- `check(snapshot, evidence?)` returns `{revision, issues}`, also when clean. Each issue has `severity` and
  `confidence`: `confirmed` (geometry proves it), `possible` (boxes suggest it; a box alone never confirms) or
  `unverified` (needs render evidence). Never report an unverified issue as a failure.
- Evidence is `{revision, observations}`; each observation names member, shot, time and view. Evidence for another
  revision throws. `continuityJson` refuses a report from another revision.
- Every run uses a fresh evaluator context, samples at the frames and every event time, and blames a problem on the
  shot that owns that sample (beat ownership from the evaluator, including the two sides of a boundary).
  One half-open predicate (`spanOwns`: `from ≤ u < to`, the final show end included) serves the evaluator, every
  requirement kind, its samples, its evidence, handover transfers and support excuses. It compares the shot and the
  local time from `locate`, never seconds: two clocks that round differently disagree about who owns a boundary.
  Allowed contacts and reaches keep their last instant too, so touching as a reach ends is not reported.
  Requirements, show/hide changes and pose changes shorter than one frame are checked at their own times and warned
  about by shot, including changes that cross a shot boundary and a first key less than a frame after the member's
  starting pose, or than the pose a later shot inherits (unless a hand holds the member there). Rotation angles are measured from the relative rotation (atan2), exact for nearly equal turns.
- Jumps compare full transforms on both sides of every instant (position and turn) and frame to frame, where turning
  faster than 720 degrees a second also counts (allowing one step of the time grid); a held object is judged at its holder's size. Repeats of one problem are merged into intervals or get distinct ids.
- Issue ids are `rule:` plus URI-encoded parts, unique within a report. A `fix` is offered only if, after applying
  it, the check no longer reports that issue and reports nothing new; apply it with the report's revision.
- Passing-through uses oriented boxes (posed joint boxes for rigs and for skeletons that play clips), not meshes. Upright checks need `profile.up`.

## GLB input

- `@stash/scene/glb` is pure and treats every file as hostile: GLB 2 only, one embedded buffer, no URIs, only listed
  required extensions, no sparse accessors, bounded counts, offsets and texture sizes (from headers alone), no SVG
  images, single-parent cycle-free nodes. It never throws on bad bytes; deep or looping structures are refused fast.
- Draco and meshopt compression (`KHR_draco_mesh_compression`, `EXT_meshopt_compression`, `KHR_meshopt_compression`)
  and GPU instancing (`EXT_mesh_gpu_instancing`) are refused wherever they appear: in `extensionsUsed` or on any
  object. The reader could not measure what they draw.
- Work is bounded, not only size: at most 256 clips, 50,000 animation channels, 64 skins, 1,000,000 triangles
  (counting stops at the limit) and 64 million decoded numbers over the whole read. Shared key-time accessors are
  checked once, and duplicate clip names get their suffix without rescanning. Stored profiles and motion
  (`checkProfile`, `checkMotion`) have matching upper bounds (`ASSET_CAPS`), so a row can never hold more than intake
  could have produced. `parseScene` checks the byte limit before it resolves any reference.
- A clip with channels that move nodes other than joints is refused with a note.
- Size, bounds and support points come from the corners of faces that have an area. A face draws nothing when its
  smallest height is at most a millionth of its longest edge or of its distance from the origin: its corners are one
  point or one line as far as float32 positions can tell. Loose vertices, points, lines and collapsed faces have no
  size either, and a file with nothing else is refused. Any other face is part of the model, however small or far away.
  `readback_usd.py` measures a package by the same rule, from the member's own origin: a model drawn thousands of its
  own sizes away from its file's origin can be refused at export for thin parts only one side counts.
- Joint weights are read as glTF writes them and as the exporter's importer takes them. Refused with a plain sentence:
  a negative weight, a weight above 1 (both with a millionth of slack), a vertex weighted twice to one joint, a vertex
  whose weights add up to less than 0.0001 (nothing says how it moves), a weight that is not a number, a joint index
  past the skin's joints, and joints without weights or weights without joints. A vertex whose weights add up to
  anything else is scaled to 1, as players and Blender's importer do, so the stage, the package and a player agree.
  The weight sets themselves must be as glTF requires: `JOINTS_n` and `WEIGHTS_n` in pairs numbered from 0 with no
  gaps, joint numbers four unsigned bytes or shorts per vertex, weights four floats or normalized unsigned bytes or
  shorts, and a shape on a skinned object must have at least one set ("no reader knows how its skeleton moves it").
- Rig detection matches names, then structure. Feet and hands are calibrated from the rest pose.

## Export (Node only)

- Exports require `assetsTrusted: true`: the caller vouches that the owner made every model file. Blender opens those
  files and is not a sandbox. Files from elsewhere first need an isolated worker (no network; limits on files, CPU,
  memory, disk and time), which does not exist yet. Without the flag the result is `failed: untrusted`.
- `@stash/scene/export` runs two fixed Blender scripts (`export_stage.py` writes the package, `readback_usd.py`
  reopens it with OpenUSD) with absolute tool paths from options or
  `STASH_BLENDER_PATH` / `STASH_USDCHECKER_PATH`. No tool means `{status: "needs-blender"}`, not an error.
- `planExport` checks every model's bytes against the requested digest, the profile and sha256 before Blender starts:
  `asset-mismatch`, `missing-model`, `missing-motion` and `empty` are failures, never a partial "ok". It also inspects
  each file again, with the default size limits, and compares the intake calibration with the supplied profile
  (ignoring `up`, which the owner may set) and every supplied clip with the file's own (clips no shot plays may be left
  out); a difference is `asset-mismatch`, and a file over the
  default limits (checked at intake with larger ones) is `asset-mismatch` naming the limit. A clip move in a shot
  whose samples are missing or drive no joint of the rig is `missing-motion`: the evaluator keeps the rest pose for a
  preview, but a package would freeze the figure silently.
- `planExport` refuses three sizes with a plain sentence, all before Blender starts. Before any motion is built: a
  stage whose skeleton joints times frames exceed 520,000 joint-frames (five figures of 70 joints for 60 s fit; the
  sentence gives the longest show that would). Both sides of every held jump count as frames here, and the holds are
  counted before the held bake is built; when the jumps outweigh the frames the sentence says to use fewer cuts,
  shows and hides or stepped keys. Before each model is copied: models over 256 MB in total,
  counted on the files as given, once per figure, so member order does not matter. After the motion is built
  and written as text: motion data over 96 MB (`MAX_DATA_BYTES`, the same number `export_stage.py` enforces).
  The joint-frame limit is an estimate that stops hopeless shows early; the data limit is exact and checked on its own. Options may lower these limits, never raise them.
  The hash, the inspection and the scale floor run once per file however many members share it.
  Planning keeps running maxima, never spreads a data-sized array into a call, so an 88-joint rig over four 15 s
  shots plans. Anything planning still throws becomes a plain refusal ("The stage could not be planned for export
  (…), so nothing was exported."), never an exception.
- The rewrite Blender reads keeps only listed extensions (texture transform, mesh quantization and the PBR material
  extensions) and drops every `extras`. Lights (`KHR_lights_punctual`) and material variants are no longer carried
  into a package, and neither are custom properties.
- Blender imports each model with bind-pose guessing off, removes its clips, and sets every skeleton to the glTF node
  rest pose with each node's own scale (the importer leaves scale off bone rests and can leave a clip's first pose).
  OpenUSD cannot split a transform whose scales multiply to under 1e-10, and one such joint costs the whole skeleton its
  motion. `planExport` therefore keys a joint scaled below 0.0005 at 0.0005, but only when that moves no drawn point by
  more than 0.001 of the model's height in any pose (`scaleFloor`, `FLOOR_REACH_OF_HEIGHT`: 0.08 mm on an 80 mm
  figure): a part hidden by shrinking its joint. The package
  shows such a part as a speck, and the readback expects it where the file draws it. When a visible part hangs on the joint
  (its bind matrix, a child joint or a child mesh undoes the scale) the export is refused with that reason.
  Blender floors only the bones of the armature it animates. Its glTF importer puts each skin's armature at the
  deepest common ancestor of the skin's joints (or that node's parent when it is a joint), so skins sharing that node
  share an armature. The plan records exactly the floored nodes of the rig's armature per member (`floored`, from
  `scaleFloor`'s `armature`), and the readback floors those and no others: a tiny joint in a second skeleton with
  its own armature is expected as the file draws it, and one sharing the rig's armature as a speck at the floor.
- Blender's importer rests each bone at its node's position and turn without its scale, and bakes each skinned point
  once into that rest from its weighted joints. That matches glTF only where every joint a point blends was bound at
  its rest and at the same size. `planExport` skins every shape both ways at each exported frame (and at rest for a
  member that stands still) and refuses, before Blender starts, a model whose points would land more than 0.1% of its
  height apart, naming how many millimetres ("Bind the model at its rest pose and apply its joints' scale"). A model
  whose joints are bound apart but whose points each follow one joint is exported as before. The importer also puts an
  object parented to a bone at the bone's unscaled length while the bone itself is scaled down by the armature's
  largest scale; `export_stage.py` moves each such object back to its bone's tail. On a skeleton mirrored along all
  three axes neither the largest scale nor the largest size puts it back (1.3 and 2 mm off on a test rig), so such a
  part is refused in plain words; one or two mirrored axes export as before.
- Turns are written as quaternions (`xform_op_mode="TOS"`), each one on the same side as the one before, so a player
  never spins the long way round between frames. Every jump the stage makes off the 24 fps grid (a STEP key, a
  member shown or hidden, a hold starting or ending, a shot cut) is written as two samples a thousandth of a frame
  apart at its own time code (`ExportData.holds`, at most 1440), so a player holds the pose before up to that instant
  and never grows a member out of nothing between frames. A jump on a whole frame replaces that frame's sample. A
  jump at the very end is held into the last frame, and one at the start needs no hold.
  Holds are shared by all tracks rather than kept per track: per-track holds would change the data format, the
  Python keying and the read-back's sample model together, and a missed track would bring back the smear the holds
  exist to stop. Their cost is charged to the joint-frame limit instead.
- A skeleton whose clip changes joint sizes is exported from each joint's whole matrix at every frame (`joints.kept`,
  with `joints.rest`), not from turn deltas. Blender's matrices are single precision, so the script composes the
  poses in double precision and gives Blender only each bone's own place, turn and size; a bone that would need a
  shear to keep its shape (more than 1e-4 of its size) fails the export with that reason. A joint a clip shrinks
  below 0.0005 is keyed at the larger of its size and 0.0005 on each axis, and readback expects it there. The floor is
  on the joint's own size, the one its bone keys: a node between joints is a bone of its own and the armature is
  Blender's object, so a size the stage folds them into (a bulb under a pivot scaled 0.01) is divided by that fold
  first (`scaleFloor`'s `folds`; `SizeFloor.fold`), and a joint is kept no smaller than 0.0005 times its fold. For such a
  joint `scaleFloor` bounds the difference that makes (how far its least size falls below 0.0005, times the distance
  from the joint in its own units,
  stretched by the most every node above is ever scaled, plus any difference carried down from above) rather than
  adding where the point is with and without the floor, which would count a joint at full size most of the time twice
  over. Rest matrices (`joints.rest`) are written at full precision: rounded to nine decimals a joint at a tiny rest
  scale loses its axes. Kept matrices stay on the 1e-9 grid: a turned joint at the floor under a pivot scaled 0.001
  and an armature scaled 100 still reads back true. A joint at the floor must still stay within reach. A whole
  figure that grows from nothing about its feet exports: the bound adds every bone from the feet to the top of the
  head, a little over the height, which is why the reach is 0.001 of the height and not 0.0005. A box standing on its
  joint that shrinks to nothing exports too, and one dipping to 0.000499 is charged only its 0.000001 below the floor.
  A box held well above the joint that shrinks it to nothing is refused ("a visible part on a joint scaled to almost
  nothing"): its speck lands further from the point the stage draws than the reach allows.
  A node between joints that the file itself scales below the floor (a pivot scaled 0.0001 above a bulb) is a bone
  Blender keeps at the floor for good, and Blender poses each child bone against the parent bone it was given, so
  the floor carries down: the plan records each such node (`ExportPlan.sized`'s `between`: its driving joint, its
  rest relative to that joint, how much the floor grows it and the joints below it), and readback expects every
  joint under it grown about that node by the same amount.
- Blender writes joint scales as half floats through OpenUSD's sparse value writer, which skips a frame whose sizes
  all differ little from the last one (measured with Blender 5.3: a held change under about 0.01 is dropped, a ramp of
  0.001 a frame is thinned to about every fifth frame; sizes came back 0.4% to 1.5% off). For a skeleton that changes size the script
  therefore writes every frame's scales into the package again after the export and packs it again. Packages
  without sizes are written as before.
- Results: `ok` (complete, reads back as the bake, and `usdchecker --arkit` passed), `incomplete` (members left out on purpose, listed in
  `omitted`: empty members and pictures), `unvalidated` (no validator), `invalid` (validator failed), or `failed` with
  a `reason` (`timeout`, `cancelled`, `error`, `asset-mismatch`, `missing-model`, `missing-motion`, `empty`,
  `readback`, `untrusted`). A package report (`stats.json`) missing any planned member, or a package with no bytes, is
  `failed: empty`; a member missing from the package itself is found by the readback (`failed: readback`). When several of the first group apply,
  the order is `invalid`, `unvalidated`, `incomplete`.
- Isolation, honestly: Blender runs in its own process group (killed as a group on timeout, cancel and exit), with
  a scrubbed environment (home and temp inside the job folder), `--factory-startup --disable-autoexec
  --offline-mode`, in a private (0700) job folder removed afterwards. Scene text and file names reach the tool only
  inside `data.json`, never on the command line or in the script. Blender's user folders (`BLENDER_USER_*`) point at
  an empty read-only folder inside the job, and Python runs with `PYTHONSAFEPATH=1`; cleanup still removes it all.
  A tool path must be a regular executable file. A timeout must be a finite number of milliseconds above 0 and at most an hour, and one
  deadline covers the whole export (planning, Blender, readback, comparison and validator together): a package
  finished after the deadline is `failed: timeout`, and an export its caller cancelled is `failed: cancelled`. Files a job writes (`stats.json`, the
  package, the readback) are read through one helper: no links, a regular file, size checked on the open handle
  against fixed limits. Script errors are reported with the job folder shown as `<job>`, one line of at most 300
  characters. The readback query is built from known keys only, bounded, and checked before it is written.
  It is not a container: Blender can still read files the user can read and could reach the network if its own
  offline mode were bypassed.
- Every export reopens its own package and compares it with the bake at every sample, up to the longest show the
  stage allows (60 s at 24 fps, 1441 frames). Nothing is picked, so no move, however short, falls between read
  frames. The reader writes its numbers apart from their description: `out.json` holds counts, names and boxes, and
  `out.json.bin` little-endian 32-bit floats (per member and time: place 3, turn 4, scale 3, undrawn 1, then each
  asked joint in the query's order with 7 numbers, 16 for a sized member, whose 9 more are its whole 3×3 from its
  bind; then every distinct drawn point per shape frame). Its size is bounded by the joint-frame limit (520,000
  joint-samples, read at and between samples: at most about 66 MB of joints at 16 numbers each) and the triangle
  limit; the reader works the size out first and refuses in plain words a read-back over `MAX_READBACK_BYTES`
  (256 MB) before writing it. Measured with Blender 5 on four figures of 90 joints whose clips size every joint, 10 s
  (241 samples, all joints read at and between samples): 10.7 MB of numbers and 9 KB of description, read in 15 s at
  a 330 MB peak, against 62 MB of JSON, 18 s and 444 MB before, when sized joints were not read between frames. Checked for root position, rotation and visibility scale and every exported joint's world position and turn
  from its bind pose, however small the joint's scale; for a joint whose clip sizes it, its whole 3×3 (turn and size)
  instead of the turn, within 0.2% of its largest entry at every frame (a size frozen 0.4% short fails), measured from
  the bone's rest as the package has it (the rig's armature, `ExportPlan.sized`'s `enclosing`, times the bone's
  unscaled rest in it, so an armature in centimetres or turned reads back as the plain one); and each joint's own size
  along each of its axes (its parent's matrix inverted times its own, both worked back from the read-back), within
  0.2% of that axis, so a thin axis frozen while the others are 600 times larger fails too (sizes reach the package as
  half floats, about 1 part in 2048), and the direction of each of those axes within 0.25 degrees, so a 90 degree
  roll missing from a joint flattened along two axes fails (measured: within 0.002 degrees on true packages). A joint
  whose parent the package shrinks to nothing has no own size to judge, and that is a failure, not a pass; the drawn shape at the first, middle and last frame,
  with skinned meshes deformed as a player does (UsdSkel) and compared with the file skinned at the evaluator's
  joints for that frame, every joint-weight set counted (intake refuses more than 8 sets on a shape; a model whose posed shape cannot be
  worked out fails). A posed shape is measured as drawn before anything needs the rest, so a part, or the whole
  figure, sized to nothing at a shape frame is a speck, not a failure.
  Tolerances: roots 0.01 mm, joint positions 0.1 mm, rotations 0.05 degrees, shapes 0.1% of
  the height. Shapes are compared as whole-member boxes over the points faces use and, at the same three frames, point
  by point: every distinct drawn point read back, each within 0.1% of the height of a point the file puts there, so a
  shape bent inside its own box fails. It also runs the other way: every distinct corner of a triangle wider than the
  tolerance every way, as the evaluator skins it, must have a drawn point in the package within the tolerance, so a
  corner moved onto another corner fails. Both ways compare every point of every model intake accepts (up to its
  1,000,000 triangles), matched in cells as wide as the tolerance, so the work grows as n log n; there is no cap past
  which a check stops. A frame whose drawn points were not measured at all fails. Each member's root is also read halfway between every two
  neighbouring samples, where a player joins them, and must sit where the two samples join to (position, turn per
  axis, and scale on each axis): a member that grows between frames where the stage shows it at once, a turn written
  as angles, or one written on the far side of the one before all fail. Joints are read between frames too, on the
  samples beside every jump and between neighbouring frames: each must sit (0.1 mm) and turn (0.05 degrees) where a
  player joining the two samples' local poses puts it. A joint whose clip sizes it is checked there too: the two
  samples' local poses (against `enclosing` for a root) are each split into place, turn and size, joined as a player
  joins them (place and size along a line, turn the short way), put back together and chained, and the joint must sit
  there (0.1 mm) with its whole 3×3 within 0.2% and its own size and axes as at a sample. Sizes are joined as OpenUSD
  joins them: from the package's half floats, with the result kept as a half again (`joinedKept`). That is one more
  rounding than at a sample, up to 1 part in 2048 a joint, carried down the rig. Joined at full precision, a figure
  three joints deep, settling about 5% of size a frame before a cut, read 0.22% off and its good package was refused. A time sample the package
  writes at no time code of the table (`offCodes`) moves a part where nothing is checked and fails in plain words.
  Every comparison owed is counted against those made (`ExportPackage.checked`: joints at samples and between them,
  points read and drawn, per member and in all); a shortfall fails, so a check that could not run never passes. Answers from the reader are lists in the order asked and are
  matched to the questions by position, never by the text of a time. Visibility is checked both ways (a hidden
  member drawn, a shown one hidden), and a member stretched more along one axis than another fails. It also checks that the package was written for this revision (written on the show), that the member
  roots listed from the package are exactly the planned ones with no meshes outside them, that each carries its
  member id (and lettering, whose width must match the width Blender set and which the report must give), faces, skin binding, units, frame rate,
  time range and the default prim. Any difference is `failed: readback`. Measured on good packages: joint turns
  within 0.0001 degrees, skinned shapes within 0.0001 mm. Hidden members get scale 0.001 in the export only.
- `card.json` layers name their file in `file`, with only the player's fields (`PLAYER_LAYER_FIELDS`). `beats.json`
  `layers` are the names of the layers that play or appear in that beat. Neither has a version field.
  Beats and their sounds share one set of boundaries: each shot's end rounded to the millisecond, and the exported
  length (whole frames, rounded up: 6.1 s becomes 6.125 s) at full precision for the last beat, so beat seconds add
  up to the card's duration. A sound is listed in the beats its own times overlap. `cardJson` refuses (throws on) a
  sound that starts before 0 or at or after the show's end, ends before it starts, or ends after the show; sounds
  are never clipped. Export stays at 24 fps; events shorter than one frame are warned about by `check`.
  Trigger image, model and sound file names must each be one plain name (letters, digits, `.`, `_`, `-`; starting
  with a letter, digit or `_`; at most 128 characters; no folders),
  and a volume must be a finite number from 0 to 1; anything else is refused.

## Running exports in a server

`exportStage` is safe to call, not cheap. A server that offers it must:

- run one export at a time, in a queue, never several Blenders at once;
- call it in a separate process or worker: planning five figures for 30 s blocks its thread for about 2 s
  (about 3.5 s for 60 s);
- pass an `AbortSignal` and abort it on shutdown, so Blender's process group is killed and the job folder removed;
- never take tool paths, timeouts, budgets or `keepDir` from a request. Those are the server's own settings.

## Tests

- `pnpm --filter @stash/scene test`. The Blender proofs (`export.proof.test.ts`, `export.skeleton.proof.test.ts`,
  `skeleton-clips.proof.test.ts` and the clip export in `clip.test.ts`) skip with a stated reason when the tools are absent; run them wherever Blender is installed.
  `export.safety.test.ts` uses a fake Blender script and runs everywhere with `/bin/sh`.
  Core and `glb` sources may import only each other and `zod` (`purity.test.ts`).
