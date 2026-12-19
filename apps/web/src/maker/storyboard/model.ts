import {
  containerLockProblem, createFrame, duplicate, FRAME_DUPLICATE_GAP, frameChildren, getLivePanel,
  joinMake, LOCAL, makeFrames, moveBy, obstacles, PLACEMENT_GAP, rename, SERVER, setPages, setShot, type OpOrigin,
} from "@stash/doc";
import { clipLayout, SHOT_CAPTION_BAND, SHOT_DEFAULTS, STORYBOARD_FILL, STORYBOARD_LIMITS, WORLD_LIMIT, type ClipTimeline, type FrameNode, type ShotPatch } from "@stash/schema";
import type * as Y from "yjs";

export { SHOT_CAPTION_BAND };
export { STILL_SLOT, setShotStill } from "@stash/doc";

export interface Shot { id: string; page: number; caption: string; shotType: string; shotCamera: string; durationS: number; transition: "cut" | "fade"; frame: FrameNode }
export interface ShotTime { id: string; startS: number; endS: number; fadeS: number }
export type EditResult = { ok: true; ids: string[] } | { ok: false; reason: string };

export const shotOf = (f: FrameNode, index: number): Shot => ({
  id: f.id, page: index, caption: f.shotCaption ?? SHOT_DEFAULTS.shotCaption, shotType: f.shotType ?? SHOT_DEFAULTS.shotType,
  shotCamera: f.shotCamera ?? SHOT_DEFAULTS.shotCamera, durationS: f.shotDurationS ?? SHOT_DEFAULTS.shotDurationS,
  transition: index === 0 ? "cut" : (f.shotTransition ?? SHOT_DEFAULTS.shotTransition), frame: f,
});
export const readShots = (doc: Y.Doc, makeId: string): Shot[] => makeFrames(doc, makeId).map(shotOf);
export const boardLayout = (shots: readonly Pick<Shot, "id" | "durationS" | "transition">[]): { segments: ShotTime[]; totalS: number } =>
  clipLayout({ segments: shots.map((s, i) => ({ id: s.id, durationS: s.durationS, transition: i === 0 ? "cut" : s.transition })) as unknown as ClipTimeline["segments"] });

export function shotAt(layout: { segments: ShotTime[]; totalS: number }, t: number): { index: number; fadeIn: number } {
  const segs = layout.segments;
  if (!segs.length) return { index: -1, fadeIn: 1 };
  const time = Math.min(Math.max(t, 0), layout.totalS);
  let index = 0;
  for (let i = 0; i < segs.length; i++) if (time >= segs[i]!.startS) index = i;
  const s = segs[index]!;
  return { index, fadeIn: s.fadeS > 0 ? Math.min(1, (time - s.startS) / s.fadeS) : 1 };
}

export function shotSeekS(layout: { segments: ShotTime[]; totalS: number }, index: number): number | null {
  const seg = layout.segments[index];
  if (!seg) return null;
  return Math.max(seg.startS, Math.min(seg.startS + seg.fadeS + 1e-3, (layout.segments[index + 1]?.startS ?? layout.totalS) - 1e-3));
}
export const sumDurations = (shots: readonly Pick<Shot, "durationS">[]) => shots.reduce((s, x) => s + x.durationS, 0);
export const formatS = (s: number) => `${Math.round(s * 10) / 10} s`;

export function rowSlots(frames: readonly FrameNode[], n: number, widths?: readonly number[]): { x: number; y: number }[] {
  const byX = [...frames].sort((a, b) => a.left - b.left || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (!byX.length) return [];
  const w = byX.at(-1)!.width, ws = widths ?? Array.from({ length: n }, () => w), centres = byX.map((f) => ({ x: f.left, y: f.top }));
  if (byX.every((f) => f.width === w) && ws.every((x) => x === w) && centres.every((c, i) => i === 0 || c.x - centres[i - 1]!.x >= w)) {
    const step = centres.length > 1 ? centres.at(-1)!.x - centres.at(-2)!.x : w + FRAME_DUPLICATE_GAP;
    const safe = step >= w ? step : w + FRAME_DUPLICATE_GAP;
    while (centres.length < n) centres.push({ x: centres.at(-1)!.x + safe, y: centres.at(-1)!.y });
    return centres;
  }
  const gaps = byX.slice(1).map((f, i) => Math.max(FRAME_DUPLICATE_GAP, f.left - f.width / 2 - (byX[i]!.left + byX[i]!.width / 2)));
  const out = [{ x: byX[0]!.left - byX[0]!.width / 2 + ws[0]! / 2, y: byX[0]!.top }];
  for (let i = 1; i < n; i++) {
    const prev = out[i - 1]!;
    out.push({ x: prev.x + ws[i - 1]! / 2 + (gaps[i - 1] ?? gaps.at(-1) ?? FRAME_DUPLICATE_GAP) + ws[i]! / 2, y: byX[i]?.top ?? prev.y });
  }
  return out;
}

type Box = { left: number; top: number; width: number; height: number };
type Plan = { slots: { x: number; y: number }[]; dy: number; pins: string[] };
const touches = (a: Box, b: Box) => b.left < a.left + a.width + PLACEMENT_GAP && b.left + b.width > a.left - PLACEMENT_GAP && b.top < a.top + a.height + PLACEMENT_GAP && b.top + b.height > a.top - PLACEMENT_GAP;
const NO_ROOM = "The shots do not fit in a row here. Move them apart and try again.";
const OFF_WORLD = "The shots would leave the canvas here. Move the board in from the edge and try again.";
const inWorld = (v: number) => v >= -WORLD_LIMIT && v <= WORLD_LIMIT;
const no = (reason: string): EditResult => ({ ok: false, reason });
const AUTO_NAME = /^Shot \d+( \(copy\))?$/;

function planRow(doc: Y.Doc, frames: readonly FrameNode[], ordered: readonly Pick<FrameNode, "width" | "height">[], slots: readonly { x: number; y: number }[]): Plan | null {
  const boxes = ordered.map((f, i) => ({ left: slots[i]!.x, top: slots[i]!.y, width: f.width, height: f.height }));
  if (framesOverlap(boxes)) return null;
  const own = new Set(frames.map((f) => f.id)), mine = new Set(own);
  for (const f of frames) { for (const n of frameChildren(doc, f.id)) mine.add(n.id); if (f.parentId) mine.add(f.parentId); }
  const others: Box[] = [], pins: (Box & { id: string })[] = [], fixed: Box[] = [];
  for (const b of obstacles(doc)) {
    if (mine.has(b.id)) continue;
    const panel = getLivePanel(doc, b.id);
    if (!panel?.targetIds.some((t) => own.has(t))) others.push(b);
    else if (panel.locked) fixed.push(b);
    else pins.push(b);
  }
  const claimed = boxes.map((b) => ({ left: b.left - b.width / 2, top: b.top - b.height / 2, width: b.width, height: b.height + SHOT_CAPTION_BAND }));
  let dy = 0;
  for (let i = 0; i < 1000; i++) {
    const moved = [...claimed, ...(dy ? pins : [])].map((b) => ({ ...b, top: b.top + dy }));
    const blockers = (dy ? [...others, ...fixed] : others).filter((o) => moved.some((r) => touches(r, o)));
    if (!blockers.length) return { slots: slots.map((s) => ({ x: s.x, y: s.y + dy })), dy, pins: dy ? pins.map((p) => p.id) : [] };
    dy += Math.max(...blockers.map((o) => o.top + o.height + PLACEMENT_GAP - Math.min(...moved.map((r) => r.top))));
  }
  return null;
}

function fitsWorld(doc: Y.Doc, moves: readonly { frame: Pick<FrameNode, "id" | "left" | "top">; to: { x: number; y: number } }[], plan: Plan): boolean {
  const ok = (left: number, top: number, dx: number, dy: number) => inWorld(left + dx) && inWorld(top + dy);
  for (const { frame, to } of moves) {
    const dx = to.x - frame.left, dy = to.y - frame.top;
    if (!ok(frame.left, frame.top, dx, dy) || (frame.id && frameChildren(doc, frame.id).some((n) => !ok(n.left, n.top, dx, dy)))) return false;
  }
  return plan.pins.every((id) => { const p = getLivePanel(doc, id); return !p || ok(p.left, p.top, 0, plan.dy); });
}

function placeOnSlots(doc: Y.Doc, ordered: readonly FrameNode[], plan: Plan, origin: OpOrigin) {
  if (plan.dy && plan.pins.length) moveBy(doc, plan.pins, 0, plan.dy, origin);
  ordered.forEach((f, i) => { const at = plan.slots[i]!; if (f.left !== at.x || f.top !== at.y) moveBy(doc, [f.id], at.x - f.left, at.y - f.top, origin); });
}
const renumber = (doc: Y.Doc, makeId: string, origin: OpOrigin) =>
  makeFrames(doc, makeId).forEach((f, i) => { const want = `Shot ${i + 1}`; if (f.name !== want && AUTO_NAME.test(f.name)) rename(doc, f.id, want, origin); });

export function reorderShots(doc: Y.Doc, makeId: string, orderedIds: readonly string[], origin: OpOrigin = LOCAL): EditResult {
  const frames = makeFrames(doc, makeId), byId = new Map(frames.map((f) => [f.id, f]));
  if (orderedIds.length !== frames.length || new Set(orderedIds).size !== frames.length || orderedIds.some((id) => !byId.has(id)))
    return no("The shots changed while you dragged. Try again.");
  if (orderedIds.every((id, i) => frames[i]!.id === id)) return { ok: true, ids: [] };
  if (frames.some((f) => f.locked)) return no("A shot is locked. Unlock it first.");
  const ordered = orderedIds.map((id) => byId.get(id)!);
  const plan = planRow(doc, frames, ordered, rowSlots(frames, frames.length, ordered.map((f) => f.width)));
  if (!plan) return no(NO_ROOM);
  if (!fitsWorld(doc, ordered.map((frame, i) => ({ frame, to: plan.slots[i]! })), plan)) return no(OFF_WORLD);
  doc.transact(() => { setPages(doc, [...orderedIds], origin); placeOnSlots(doc, ordered, plan, origin); renumber(doc, makeId, origin); }, origin);
  return { ok: true, ids: [...orderedIds] };
}

export function addShot(doc: Y.Doc, makeId: string, afterId: string, mode: "blank" | "duplicate", origin: OpOrigin = LOCAL): EditResult {
  const shots = readShots(doc, makeId), at = shots.findIndex((s) => s.id === afterId);
  if (at < 0) return no("That shot is no longer on the board.");
  if (shots.length >= STORYBOARD_LIMITS.maxShots) return no(`A storyboard holds ${STORYBOARD_LIMITS.maxShots} shots at most.`);
  const src = shots[at]!, addS = mode === "duplicate" ? src.durationS : SHOT_DEFAULTS.shotDurationS;
  if (sumDurations(shots) + addS > STORYBOARD_LIMITS.maxDurationS + 1e-9) return no(`That would run past ${STORYBOARD_LIMITS.maxDurationS} s. Shorten a shot first.`);
  const frames = shots.map((s) => s.frame);
  if (frames.some((f) => f.locked)) return no("A shot is locked. Unlock it first.");
  if (mode === "duplicate" && containerLockProblem(doc, src.frame.parentId)) return no("This shot is in a locked group. Unlock it first.");

  const size = { width: src.frame.width, height: src.frame.height }, sizes = [...frames.slice(0, at + 1), size, ...frames.slice(at + 1)];
  const plan = planRow(doc, frames, sizes, rowSlots(frames, frames.length + 1, sizes.map((f) => f.width)));
  if (!plan) return no(NO_ROOM);
  const slots = plan.slots;
  const added = { frame: mode === "duplicate" ? src.frame : { id: "", left: slots[at + 1]!.x, top: slots[at + 1]!.y }, to: slots[at + 1]! };
  const kept = [...frames.slice(0, at + 1).map((frame, i) => ({ frame, to: slots[i]! })), ...frames.slice(at + 1).map((frame, i) => ({ frame, to: slots[at + 2 + i]! }))];
  if (!fitsWorld(doc, [...kept, added], plan)) return no(OFF_WORLD);
  let newId = "";
  doc.transact(() => {
    newId = mode === "duplicate"
      ? duplicate(doc, [src.id], origin)[0]!
      : createFrame(doc, { makeType: "storyboard", presetId: src.frame.presetId, ...size, x: slots[at + 1]!.x, y: slots[at + 1]!.y, name: `Shot ${at + 2}`, background: STORYBOARD_FILL }, origin);
    joinMake(doc, newId, makeId, at + 1, origin);
    const order = [...frames.slice(0, at + 1).map((f) => f.id), newId, ...frames.slice(at + 1).map((f) => f.id)];
    setPages(doc, order, origin);
    const byId = new Map(makeFrames(doc, makeId).map((f) => [f.id, f]));
    placeOnSlots(doc, order.map((id) => byId.get(id)!), plan, origin);
    renumber(doc, makeId, origin);
  }, origin);
  return { ok: true, ids: [newId] };
}

export function reconcileBoard(doc: Y.Doc, makeId: string): boolean {
  try {
    const frames = makeFrames(doc, makeId);
    if (!frames.some((f, i) => i > 0 && f.page === frames[i - 1]!.page) || frames.some((f) => f.locked) || frames.length > 100) return false;
    const plan = planRow(doc, frames, frames, rowSlots(frames, frames.length, frames.map((f) => f.width)));
    if (!plan || !fitsWorld(doc, frames.map((frame, i) => ({ frame, to: plan.slots[i]! })), plan)) return false;
    doc.transact(() => { setPages(doc, frames.map((f) => f.id), SERVER); placeOnSlots(doc, frames, plan, SERVER); }, SERVER);
    return true;
  } catch { return false; }
}

export function editShot(doc: Y.Doc, makeId: string, frameId: string, patch: ShotPatch, origin: OpOrigin = LOCAL): EditResult {
  const shots = readShots(doc, makeId), shot = shots.find((s) => s.id === frameId);
  if (!shot) return no("That shot is no longer on the board.");
  if (shot.frame.locked) return no("This shot is locked. Unlock it first.");
  if (patch.shotDurationS !== undefined && patch.shotDurationS > shot.durationS + 1e-9 && sumDurations(shots) - shot.durationS + patch.shotDurationS > STORYBOARD_LIMITS.maxDurationS + 1e-9)
    return no(`That would run past ${STORYBOARD_LIMITS.maxDurationS} s.`);
  try { setShot(doc, frameId, patch, origin); } catch { return no("That value does not fit a shot."); }
  return { ok: true, ids: [frameId] };
}

export function framesOverlap(frames: readonly Pick<FrameNode, "left" | "top" | "width" | "height">[]): boolean {
  for (let i = 0; i < frames.length; i++)
    for (let j = i + 1; j < frames.length; j++) {
      const a = frames[i]!, b = frames[j]!;
      if (Math.abs(a.left - b.left) * 2 < a.width + b.width && Math.abs(a.top - b.top) * 2 < a.height + b.height) return true;
    }
  return false;
}
