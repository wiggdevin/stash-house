# Vendored scroll runtime (scroll-mode sites)

Pinned files. Do not edit them except as a numbered Stash patch below: every change updates `hashes.ts` and this table.
A new upstream version replaces the files the same way.

Two pins (`hashes.ts`):

- **Served pin** (`SCROLL_RUNTIME_SERVED_HASHES`): the files preview serves (with `integrity`) and export writes.
- **Stored pin** (`SCROLL_RUNTIME_STORED_HASHES`): the copy the builder writes into every rev's `runtime/` folder,
  frozen at upstream 0.3.1 (rebuilt from `scrollcraft.js` by `UPSTREAM_HUNKS` in `../scroll.ts`). A release before
  Stash patch 1 checks a rev's copy against these exact bytes, so a rev built now still previews and exports after a
  rollback. The stored-copy check accepts exactly this pin. Nothing executes the stored copy.

| File | Source | sha256 |
|---|---|---|
| `scrollcraft.js` | nateherkai/scroll-craft v0.3.1, commit `75d81f74e83692add18cd7a8a8e078b8a887a579`, `plugins/nateherk-design/skills/scroll-craft/engine/scrollcraft.js`, plus Stash patches 1 through 7 (upstream bytes: `4a419b3ede51f64790af7b56c0195ea01c98a84df8e0e768ebf343956b922f39`) | `4affcf449c6cfef7c5218244a1ee7a51e0d2d62bc2c91005af1891dac39c174a` |
| `runtime/scrollcraft.js` in a stored rev | same commit and path, upstream bytes, rebuilt by `UPSTREAM_HUNKS` (stored pin only; never served) | `4a419b3ede51f64790af7b56c0195ea01c98a84df8e0e768ebf343956b922f39` |
| `scrollcraft.css` | same commit, `engine/scrollcraft.css` (byte-identical) | `e19eb3aa73b0944626ca56e6e427c76f44753481e04d60f4bac20e8cf1d7758a` |
| `boot.js` | Stash House (scroll spike, 2026-12-07): mounts the runtime with no inline script | `59b9f65a26c77cb58afd45f9b397b2143c6437100992bc5e4c22060f0ffd8619` |

The builder copies these files only when `spec.mode === "scroll"` (wave 2); a static site gets none of them.

## Stash patches

1. **Hero at load** (2026-12-10, `LOAD_CUE_MAX`, marked "Stash patch 1" in `scrollcraft.js`). In the first act of the
   page, when that act starts in the top half of the first screen, a cue whose `from` is at most 0.1 has no ramp-in: it
   is at full strength from progress 0 until its own leave (one-value cues hold). Kinetic units follow. Every other cue,
   and every later act, keeps the upstream maths.

2. **Cue timing and counts** (2026-12-15). Without an explicit reveal window a cued wipe completes
   during ramp-in. Act counters accept data-sc-count-linear. Entry counters respect a duration of zero.

3. **First drift** (2026-12-15). Mix from the original canvas over the first 35% of raw act travel. Restore it on rewind.

4. **Unknown base** (2026-12-15). If the base cannot be parsed, cut to the first drift colour when it starts. Rewind still restores the base.

5. **Rail and hidden cues** (2026-12-15, audit 3, marked "Stash patch 5"). A pan rail whose overflow a resize removes
   goes back to its own inline transform (none: its classes apply again); a rail the runtime never moved is left
   alone. A cue's pointer events are written on its first pass too, so a cue hidden at load takes no clicks (a visible
   cue's link under it stays clickable). Under reduced motion the page shows every cue, so every cue keeps its clicks.

6. **Leaning with a phone** (2026-12-31, marked "Stash patch 6"). A phone has no pointer, so `data-sc-tilt` and
   `data-sc-magnet` follow the way the device is turned instead: 20 degrees from the way it is being held is the full
   range, a magnet moves at most 24 px each way, and the resting position follows slowly. An iPhone asks its owner first, from a
   tap on the moving section that is not on a control. Turning is
   measured from the direction of gravity, so the angles' own jumps move nothing. It draws only while a part is on its
   way to a new place. Nothing moves with reduced motion, also when that is turned on later, and a page needs https.
   A strength of 0 now means none, for a mouse too. A page is built with one setting that moves an element: tilt and
   magnet are left off an element with a cue, parallax or pan, and magnet off one with tilt (`moveClash` in
   `../sanitize.ts`). A stored page keeps what it has.

7. **Reveal cleanup on destroy** (2027-01-01, marked "Stash patch 7"). Stores each video playhead's `loadedmetadata`
   and `seeked` listeners and its 2.5 s reveal fallback timer on the playhead record, guards both callbacks with
   `scDead`, and removes the listeners and clears the timer in `destroy()` so a torn-down stage is never mutated.
