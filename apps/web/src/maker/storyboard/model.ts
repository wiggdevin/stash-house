/**
 * Storyboard model (S1): the shots of a make, the board layout and the edits the panel makes. Pure over a Y doc.
 *
 * Shots are the frames of one make in `page` order. The canvas row follows the shot order: every edit that changes the
 * order (reorder, add, duplicate) also puts the frames back on the row's slots, so shot n is the n-th frame from the
 * left. Each edit is one LOCAL transaction, so one Cmd+Z undoes it. Locks and caps are checked before the transaction
 * opens: a Yjs transaction that throws half way is not rolled back.
 */
import {
  addLayer,
  createFrame,
  duplicate,
  FRAME_DUPLICATE_GAP,
  frameChildren,
  getLivePanel,
  joinMake,
  layerBindingProblem,
  layerSourceFor,
  LOCAL,
  makeFrames,
  moveBy,
  obstacles,
  PLACEMENT_GAP,
  remove,
  rename,
  reorderInFrame,
  setPages,
  SERVER,
  setShot,
  slotNodes,
  slotPlanIds,
  type LayerSourceItem,
  type OpOrigin,
} from "@stash/doc";
import { clipLayout, SHOT_DEFAULTS, STORYBOARD_LIMITS, WORLD_LIMIT, type ClipTimeline, type FrameNode, type ShotPatch } from "@stash/schema";
import type * as Y from "yjs";

export interface Shot {
  id: string;
  /** 0-based order (the frame's `page`). */
  page: number;
  caption: string;
  shotType: string;
  shotCamera: string;
  durationS: number;
  transition: "cut" | "fade";
  frame: FrameNode;
}

export interface ShotTime {
  id: string;
  startS: number;
  endS: number;
  fadeS: number;
}

/** A shot frame's keys with the defaults filled in; `index` is its place in shot order. */
export function shotOf(f: FrameNode, index: number): Shot {
  return {
    id: f.id,
    page: index,
    caption: f.shotCaption ?? SHOT_DEFAULTS.shotCaption,
    shotType: f.shotType ?? SHOT_DEFAULTS.shotType,
    shotCamera: f.shotCamera ?? SHOT_DEFAULTS.shotCamera,
    durationS: f.shotDurationS ?? SHOT_DEFAULTS.shotDurationS,
    // The first shot has nothing to fade from.
    transition: index === 0 ? "cut" : (f.shotTransition ?? SHOT_DEFAULTS.shotTransition),
    frame: f,
  };
}

export function readShots(doc: Y.Doc, makeId: string): Shot[] {
  return makeFrames(doc, makeId).map(shotOf);
}

/** The board's one layout (player, scrub bar and animatic): clipLayout over the shot keys. */
export function boardLayout(shots: readonly Pick<Shot, "id" | "durationS" | "transition">[]): { segments: ShotTime[]; totalS: number } {
  const segments = shots.map((s, i) => ({ id: s.id, durationS: s.durationS, transition: i === 0 ? "cut" : s.transition })) as unknown as ClipTimeline["segments"];
  return clipLayout({ segments });
}

/** The shot showing at time t (the later one while two crossfade), and how far into its fade-in it is (0..1). */
export function shotAt(layout: { segments: ShotTime[]; totalS: number }, t: number): { index: number; fadeIn: number } {
  const segs = layout.segments;
  if (!segs.length) return { index: -1, fadeIn: 1 };
  const time = Math.min(Math.max(t, 0), layout.totalS);
  let index = 0;
  for (let i = 0; i < segs.length; i++) if (time >= segs[i]!.startS) index = i;
  const s = segs[index]!;
  const fadeIn = s.fadeS > 0 ? Math.min(1, (time - s.startS) / s.fadeS) : 1;
  return { index, fadeIn };
}

export const sumDurations = (shots: readonly Pick<Shot, "durationS">[]) => shots.reduce((s, x) => s + x.durationS, 0);

/** Seconds as the panel shows them: "2 s", "1.5 s". */
export const formatS = (s: number) => `${Math.round(s * 10) / 10} s`;

const byLeft = (a: FrameNode, b: FrameNode) => a.left - b.left || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The row's slot centres for `n` shots. `widths` is the width of the shot at each slot, in the new order (default: the
 * last frame's width for every slot).
 * Equal widths on a row with no overlap keep today's slots: the current frame centres sorted left to right, then more
 * slots one step past the last (the last spacing, else the width plus FRAME_DUPLICATE_GAP).
 * Otherwise (3z W4: mixed sizes, or frames on top of each other after a merge) the row is laid out from the widths: it
 * starts at the leftmost frame's left edge, and the edge gap at each position is the gap the row has there now, at
 * least FRAME_DUPLICATE_GAP. Frames with the same `left` are taken in id order, so every peer gets the same slots.
 */
export function rowSlots(frames: readonly FrameNode[], n: number, widths?: readonly number[]): { x: number; y: number }[] {
  const byX = [...frames].sort(byLeft);
  if (!byX.length) return [];
  const w = byX[byX.length - 1]!.width;
  const ws = widths ?? Array.from({ length: n }, () => w);
  const centres = byX.map((f) => ({ x: f.left, y: f.top }));
  const sameWidth = byX.every((f) => f.width === w) && ws.every((x) => x === w);
  const apart = centres.every((c, i) => i === 0 || c.x - centres[i - 1]!.x >= w);
  if (sameWidth && apart) {
    const out = centres;
    const step = out.length > 1 ? out[out.length - 1]!.x - out[out.length - 2]!.x : w + FRAME_DUPLICATE_GAP;
    const safeStep = step >= w ? step : w + FRAME_DUPLICATE_GAP;
    while (out.length < n) out.push({ x: out[out.length - 1]!.x + safeStep, y: out[out.length - 1]!.y });
    return out;
  }
  const gaps = byX.slice(1).map((f, i) => Math.max(FRAME_DUPLICATE_GAP, f.left - f.width / 2 - (byX[i]!.left + byX[i]!.width / 2)));
  const gapAt = (i: number) => gaps[i] ?? gaps[gaps.length - 1] ?? FRAME_DUPLICATE_GAP;
  const out: { x: number; y: number }[] = [{ x: byX[0]!.left - byX[0]!.width / 2 + ws[0]! / 2, y: byX[0]!.top }];
  for (let i = 1; i < n; i++) {
    const prev = out[i - 1]!;
    out.push({ x: prev.x + ws[i - 1]! / 2 + gapAt(i - 1) + ws[i]! / 2, y: byX[i]?.top ?? prev.y });
  }
  return out;
}

/** The frames as they would stand on the slots (centre-anchored boxes). */
const planned = (ordered: readonly Pick<FrameNode, "width" | "height">[], slots: readonly { x: number; y: number }[]) =>
  ordered.map((f, i) => ({ left: slots[i]!.x, top: slots[i]!.y, width: f.width, height: f.height }));
const NO_ROOM = "The shots do not fit in a row here. Move them apart and try again.";

/**
 * World px under each shot kept for its card (the overlay draws it there) and kept free of other work. A panel pinned
 * to the shots sits below it (pin.ts). 3z BLOCK 2.
 */
export const SHOT_CAPTION_BAND = 180;

type Box = { left: number; top: number; width: number; height: number };
const touches = (a: Box, b: Box) =>
  b.left < a.left + a.width + PLACEMENT_GAP && b.left + b.width > a.left - PLACEMENT_GAP && b.top < a.top + a.height + PLACEMENT_GAP && b.top + b.height > a.top - PLACEMENT_GAP;

type Pin = Box & { id: string };

/**
 * Everything on the canvas that is not this board's (other frames and items, sections, panels not pinned to its shots),
 * and this board's own pinned panels. A pinned panel the row can move goes with the row (verify R6); a locked one stays
 * where it is, so it counts as other work once the row moves.
 */
function workAround(doc: Y.Doc, frames: readonly FrameNode[]): { others: Box[]; pins: Pin[]; fixed: Box[] } {
  const own = new Set(frames.map((f) => f.id));
  const mine = new Set(own);
  for (const f of frames) for (const n of frameChildren(doc, f.id)) mine.add(n.id);
  const out = { others: [] as Box[], pins: [] as Pin[], fixed: [] as Box[] };
  for (const b of obstacles(doc)) {
    if (mine.has(b.id)) continue;
    const panel = getLivePanel(doc, b.id);
    if (!panel?.targetIds.some((t) => own.has(t))) out.others.push(b);
    else if (panel.locked) out.fixed.push(b);
    else out.pins.push(b);
  }
  return out;
}

type Plan = { slots: { x: number; y: number }[]; dy: number; pins: string[] };

/**
 * The slots the shots go to, kept clear of other work (3z BLOCK 2), or null when the shots would overlap each other.
 * The board never pushes anything that is not its own: when the planned row, each shot with its caption band, would
 * touch other work, the whole row moves straight down to the first free band, keeping its x, and its own pinned panels
 * move down with it in the same transaction (verify R6), so a moved row never lands on its own strip. One plan for add,
 * duplicate, reorder and reconcile, so every peer that runs it on the same state gets the same slots.
 */
function planRow(doc: Y.Doc, frames: readonly FrameNode[], ordered: readonly Pick<FrameNode, "width" | "height">[], slots: readonly { x: number; y: number }[]): Plan | null {
  const boxes = planned(ordered, slots);
  if (framesOverlap(boxes)) return null;
  const { others, pins, fixed } = workAround(doc, frames);
  const claimed = boxes.map((b) => ({ left: b.left - b.width / 2, top: b.top - b.height / 2, width: b.width, height: b.height + SHOT_CAPTION_BAND }));
  let dy = 0;
  for (let i = 0; i < 1000; i++) {
    const moved = [...claimed, ...(dy ? pins : [])].map((b) => ({ ...b, top: b.top + dy }));
    const blockers = (dy ? [...others, ...fixed] : others).filter((o) => moved.some((r) => touches(r, o)));
    if (!blockers.length) return { slots: slots.map((s) => ({ x: s.x, y: s.y + dy })), dy, pins: dy ? pins.map((p) => p.id) : [] };
    const top = Math.min(...moved.map((r) => r.top));
    dy += Math.max(...blockers.map((o) => o.top + o.height + PLACEMENT_GAP - top));
  }
  return null;
}

const OFF_WORLD = "The shots would leave the canvas here. Move the board in from the edge and try again.";
const inWorld = (v: number) => v >= -WORLD_LIMIT && v <= WORLD_LIMIT;

/**
 * True when every node the plan moves stays inside the world: each frame with its nodes on its slot, a new shot's
 * slot (`extra`: the source shot it copies, or a blank frame's size), and the board's pinned panels. Checked before
 * the transaction opens, because moveBy would clamp each node on its own and shift a frame's nodes off it (verify R6).
 */
function fitsWorld(doc: Y.Doc, moves: readonly { frame: Pick<FrameNode, "id" | "left" | "top">; to: { x: number; y: number } }[], plan: Plan): boolean {
  const ok = (left: number, top: number, dx: number, dy: number) => inWorld(left + dx) && inWorld(top + dy);
  for (const { frame, to } of moves) {
    const dx = to.x - frame.left;
    const dy = to.y - frame.top;
    if (!ok(frame.left, frame.top, dx, dy)) return false;
    if (frame.id && frameChildren(doc, frame.id).some((n) => !ok(n.left, n.top, dx, dy))) return false;
  }
  return plan.pins.every((id) => {
    const p = getLivePanel(doc, id);
    return !p || ok(p.left, p.top, 0, plan.dy);
  });
}

export type EditResult = { ok: true; ids: string[] } | { ok: false; reason: string };
const no = (reason: string): EditResult => ({ ok: false, reason });

function refuseLocked(frames: readonly FrameNode[]): EditResult | null {
  return frames.some((f) => f.locked) ? no("A shot is locked. Unlock it first.") : null;
}

/** Move each frame (with its nodes) to the slot of its new position, and the board's pinned panels with the row. Call inside a transaction. */
function placeOnSlots(doc: Y.Doc, ordered: readonly FrameNode[], plan: Plan, origin: OpOrigin, overrides: Map<string, { x: number; y: number }> = new Map()) {
  const slots = plan.slots;
  if (plan.dy && plan.pins.length) moveBy(doc, plan.pins, 0, plan.dy, origin);
  ordered.forEach((f, i) => {
    const at = slots[i]!;
    const from = overrides.get(f.id) ?? { x: f.left, y: f.top };
    if (from.x !== at.x || from.y !== at.y) moveBy(doc, [f.id], at.x - from.x, at.y - from.y, origin);
  });
}

const AUTO_NAME = /^Shot \d+( \(copy\))?$/;

/** Auto-named shots ("Shot 3", a copy's "Shot 3 (copy)") take their new number. Named shots keep their name. Call inside a transaction. */
function renumber(doc: Y.Doc, makeId: string, origin: OpOrigin) {
  makeFrames(doc, makeId).forEach((f, i) => {
    const want = `Shot ${i + 1}`;
    if (f.name !== want && AUTO_NAME.test(f.name)) rename(doc, f.id, want, origin);
  });
}

/** New shot order (every shot id once): setPages and the row follows, one transaction. */
export function reorderShots(doc: Y.Doc, makeId: string, orderedIds: readonly string[], origin: OpOrigin = LOCAL): EditResult {
  const frames = makeFrames(doc, makeId);
  const byId = new Map(frames.map((f) => [f.id, f]));
  if (orderedIds.length !== frames.length || new Set(orderedIds).size !== frames.length || orderedIds.some((id) => !byId.has(id)))
    return no("The shots changed while you dragged. Try again.");
  if (orderedIds.every((id, i) => frames[i]!.id === id)) return { ok: true, ids: [] };
  const locked = refuseLocked(frames);
  if (locked) return locked;
  const ordered = orderedIds.map((id) => byId.get(id)!);
  const plan = planRow(doc, frames, ordered, rowSlots(frames, frames.length, ordered.map((f) => f.width)));
  if (!plan) return no(NO_ROOM);
  if (!fitsWorld(doc, ordered.map((frame, i) => ({ frame, to: plan.slots[i]! })), plan)) return no(OFF_WORLD);
  doc.transact(() => {
    setPages(doc, [...orderedIds], origin);
    placeOnSlots(doc, ordered, plan, origin);
    renumber(doc, makeId, origin);
  }, origin);
  return { ok: true, ids: [...orderedIds] };
}

/**
 * A new shot right after `afterId`: a blank frame of the same preset, or a copy of that shot with its nodes.
 * Later shots shift right one slot and the new shot takes the freed slot; one transaction. When the longer row would
 * touch other work, the whole board moves down to free space instead (planRow); nothing else moves.
 */
export function addShot(doc: Y.Doc, makeId: string, afterId: string, mode: "blank" | "duplicate", origin: OpOrigin = LOCAL): EditResult {
  const shots = readShots(doc, makeId);
  const at = shots.findIndex((s) => s.id === afterId);
  if (at < 0) return no("That shot is no longer on the board.");
  if (shots.length >= STORYBOARD_LIMITS.maxShots) return no(`A storyboard holds ${STORYBOARD_LIMITS.maxShots} shots at most.`);
  const src = shots[at]!;
  const addS = mode === "duplicate" ? src.durationS : SHOT_DEFAULTS.shotDurationS;
  if (sumDurations(shots) + addS > STORYBOARD_LIMITS.maxDurationS + 1e-9) return no(`That would run past ${STORYBOARD_LIMITS.maxDurationS} s. Shorten a shot first.`);
  const locked = refuseLocked(shots.map((s) => s.frame));
  if (locked) return locked;

  const frames = shots.map((s) => s.frame);
  // The new shot has the source's size (a blank one after a custom-size shot too: 3z W4).
  const size = { width: src.frame.width, height: src.frame.height };
  const sizes = [...frames.slice(0, at + 1), size, ...frames.slice(at + 1)];
  const plan = planRow(doc, frames, sizes, rowSlots(frames, frames.length + 1, sizes.map((f) => f.width)));
  if (!plan) return no(NO_ROOM);
  const slots = plan.slots;
  // The new shot is checked from its source (a copy brings the source's nodes) or as a bare frame (blank).
  const added = { frame: mode === "duplicate" ? src.frame : { id: "", left: slots[at + 1]!.x, top: slots[at + 1]!.y }, to: slots[at + 1]! };
  const kept = [...frames.slice(0, at + 1).map((frame, i) => ({ frame, to: slots[i]! })), ...frames.slice(at + 1).map((frame, i) => ({ frame, to: slots[at + 2 + i]! }))];
  if (!fitsWorld(doc, [...kept, added], plan)) return no(OFF_WORLD);
  let newId = "";
  doc.transact(() => {
    if (mode === "duplicate") {
      newId = duplicate(doc, [src.id], origin)[0]!;
    } else {
      newId = createFrame(doc, { makeType: "storyboard", presetId: src.frame.presetId, ...size, x: slots[at + 1]!.x, y: slots[at + 1]!.y, name: `Shot ${at + 2}` }, origin);
    }
    joinMake(doc, newId, makeId, at + 1, origin);
    const order = [...frames.slice(0, at + 1).map((f) => f.id), newId, ...frames.slice(at + 1).map((f) => f.id)];
    setPages(doc, order, origin);
    const fresh = makeFrames(doc, makeId);
    const byId = new Map(fresh.map((f) => [f.id, f]));
    placeOnSlots(
      doc,
      order.map((id) => byId.get(id)!),
      plan,
      origin,
    );
    renumber(doc, makeId, origin);
  }, origin);
  return { ok: true, ids: [newId] };
}

/**
 * 3z W3: put a merged board back in order. Two peers that each add a shot after the same shot both give it the same
 * page and slot; each edit was valid alone. When two shots share a page, the shots are taken by page then id (the
 * `makeFrames` order), get pages 0..n-1 and go on the row's slots from their widths (each frame moves with its nodes).
 * It changes nothing else: no name (not even an auto name such as "Shot 3": a person may be renaming that shot at the
 * same moment, and a rename here would win over theirs), no caption, shot key, still, text or node, and it deletes
 * nothing. After a merge two shots can keep the same auto name until the next add or reorder renumbers them.
 * Everything comes from the merged state, never from the client id, so peers that run it on the same
 * state write the same values, and a second run writes nothing.
 * Origin SERVER: not on the user's undo stack. Writes nothing (answers false) when no page is shared, a shot is locked,
 * the pages would pass the frame schema's 99, the planned row would overlap, or a moved node would leave the world
 * (verify R6). Never throws.
 * A board past the shot or length limits is kept whole: the limits are enforced on add and on the animatic, not here.
 */
export function reconcileBoard(doc: Y.Doc, makeId: string): boolean {
  try {
    const frames = makeFrames(doc, makeId);
    if (!frames.some((f, i) => i > 0 && f.page === frames[i - 1]!.page)) return false;
    if (frames.some((f) => f.locked) || frames.length > 100) return false;
    const plan = planRow(doc, frames, frames, rowSlots(frames, frames.length, frames.map((f) => f.width)));
    if (!plan || !fitsWorld(doc, frames.map((frame, i) => ({ frame, to: plan.slots[i]! })), plan)) return false;
    doc.transact(() => {
      setPages(
        doc,
        frames.map((f) => f.id),
        SERVER,
      );
      placeOnSlots(doc, frames, plan, SERVER);
    }, SERVER);
    return true;
  } catch {
    return false;
  }
}

/** Shot card fields → setShot. */
export function editShot(doc: Y.Doc, makeId: string, frameId: string, patch: ShotPatch, origin: OpOrigin = LOCAL): EditResult {
  const shots = readShots(doc, makeId);
  const shot = shots.find((s) => s.id === frameId);
  if (!shot) return no("That shot is no longer on the board.");
  if (shot.frame.locked) return no("This shot is locked. Unlock it first.");
  if (patch.shotDurationS !== undefined && sumDurations(shots) - shot.durationS + patch.shotDurationS > STORYBOARD_LIMITS.maxDurationS + 1e-9)
    return no(`That would run past ${STORYBOARD_LIMITS.maxDurationS} s.`);
  try {
    setShot(doc, frameId, patch, origin);
  } catch {
    return no("That value does not fit a shot.");
  }
  return { ok: true, ids: [frameId] };
}

/** The still layer's slot name: make_storyboard's cover layer and the ShotStillPicker's layer share it. */
export const STILL_SLOT = "sb.still";

/**
 * A library item as the shot's still: the unlocked `sb.still` layer is replaced by a layer of the item that covers the
 * frame, sent to the back so captions and text stay on top. One LOCAL transaction (one undo step). Same slot rule and
 * stable ids as `applyPlan` (`slotNodes`, `slotPlanIds`), without its frame-background write: a shot keeps its own
 * background. A locked still is kept and nothing is added.
 */
export function setShotStill(doc: Y.Doc, makeId: string, frameId: string, item: LayerSourceItem, part: string | null = null, origin: OpOrigin = LOCAL): EditResult {
  const n = readShots(doc, makeId).findIndex((s) => s.id === frameId);
  if (n < 0) return no("That shot is no longer on the board.");
  const frame = makeFrames(doc, makeId)[n]!;
  if (frame.locked) return no("This shot is locked. Unlock it first.");
  const own = slotNodes(doc, frameId, STILL_SLOT);
  if (own.some((x) => x.locked)) return no("This shot's still is locked. Unlock it first.");
  const src = layerSourceFor(item, part);
  if (typeof src === "string") return no(`That item cannot be a still: ${src}.`);
  // Checked before the transaction: addLayer throwing after the remove would leave the shot without its still.
  const bound = layerBindingProblem({ itemId: item.id, itemKind: item.kind, part: src.part, media: src.media, mediaKind: src.mediaKind }, item);
  if (bound) return no(`That item cannot be a still: ${bound}.`);
  const stale = own.map((x) => x.id);
  const [id] = slotPlanIds(doc, frameId, [{ slot: STILL_SLOT }] as never, new Set(stale));
  doc.transact(() => {
    if (stale.length) remove(doc, stale, origin);
    addLayer(
      doc,
      { id, frameId, itemId: item.id, itemKind: item.kind, part: src.part, media: src.media, mediaKind: src.mediaKind, fit: "cover", role: "background", x: 0, y: 0, width: frame.width, height: frame.height, name: STILL_SLOT },
      origin,
    );
    reorderInFrame(doc, id!, "back", origin);
  }, origin);
  return { ok: true, ids: [id!] };
}

/** True when no two frames' boxes overlap (frames are centre-anchored). */
export function framesOverlap(frames: readonly Pick<FrameNode, "left" | "top" | "width" | "height">[]): boolean {
  for (let i = 0; i < frames.length; i++)
    for (let j = i + 1; j < frames.length; j++) {
      const a = frames[i]!,
        b = frames[j]!;
      if (Math.abs(a.left - b.left) * 2 < a.width + b.width && Math.abs(a.top - b.top) * 2 < a.height + b.height) return true;
    }
  return false;
}
