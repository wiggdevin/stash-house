import type { MeasuredBox, MeasuredPart, MeasuredSample, MeasuredShot, Measurement } from "../measure/types";
import { gap, pathOf, scoreBoxMove, travel, withinLimits } from "./boxes";
import { inTime, TOLERANCE_POSITION } from "./energy";
import type { BoxLimits, BoxSample, Roi, ScoreManifest, ScoreMove, ScorePart } from "./manifest";
import type { ScoreGap } from "./run";
import { burstsOf, fades } from "./traces";

/** Most parts and moves that are scored one by one: enough for an alphabet in one shot, few enough to read. The whole-frame check covers the rest. */
export const PLAN_LIMITS = { partsPerShot: 30, movesPerShot: 120, parts: 150, moves: 400 } as const;
/** A move is only listed when its boxes travel this far, in shares of the frame. Below it start and end cannot be told from noise. */
const LEAST_TRAVEL = 0.015, LEAST_FADE = 0.3, FAINT = 0.25, LEAST_SAMPLES = 4, LEAST_MS = 120, SMALL_HOLE = 260, SLIVER = 0.02;
/** How much larger than the film itself the place left out for it may be while it travels. */
const FILM_SPREAD = 1.15;

export interface LeftOut { shot: string; /** Measured part ids. Empty when it is about the shot. */ parts: string[]; what: string; reason: string }
export interface ScorePlan {
  /** Parts are named by their measured id. */
  manifest: ScoreManifest;
  boxes: { reference: Record<string, BoxSample[]>; limits: Record<string, BoxLimits> };
  /** What the measuring left open. It keeps a verdict from being a clean pass. */
  gaps: ScoreGap[];
  /** Places filled with footage. Also in the manifest, as parts of kind "footage": their pictures are not compared. */
  footage: { shot: string; id: string; box: MeasuredBox; startMs: number; endMs: number }[];
  /** What is not scored part by part, and why. The whole-frame check still looks at all of it, footage aside. */
  leftOut: LeftOut[];
}
/** Where the measuring joined pieces into one part, or cut one into pieces, from one frame to the next, as with a line that arrives word by word. */
interface Regroup { /** Times at which this part became another group of pieces. */ at: number[]; /** It went into, or came out of, another part here. It was not really gone. */ into?: true; from?: true }
interface Planned { part: MeasuredPart; boxes: BoxSample[]; limits: BoxLimits; moves: ScoreMove[]; extra: ScorePart[]; weight: number; small: number; unclear: number; regrouped: boolean }

const share = (n: number) => `${Math.round(n * 100)}%`, middle = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1] ?? 0, clamp = (n: number) => Math.min(1, Math.max(0, n));
/** A move in words, from its largest change. */
function moveWords(a: MeasuredBox, b: MeasuredBox): string {
  const dx = b.x + b.w / 2 - a.x - a.w / 2, dy = b.y + b.h / 2 - a.y - a.h / 2, dw = b.w - a.w, dh = b.h - a.h, most = Math.max(...[dx, dy, dw, dh].map(Math.abs));
  if (Math.abs(dx) === most || Math.abs(dy) === most) return Math.abs(dx) === most ? `moves ${dx > 0 ? "right" : "left"} ${share(Math.abs(dx))}` : `moves ${dy > 0 ? "down" : "up"} ${share(Math.abs(dy))}`;
  return dw * dh > 0 && Math.min(Math.abs(dw), Math.abs(dh)) > most / 3 ? (dw > 0 ? "grows" : "shrinks") : Math.abs(dw) === most ? `gets ${dw > 0 ? "wider" : "narrower"} by ${share(Math.abs(dw))}` : `gets ${dh > 0 ? "taller" : "shorter"} by ${share(Math.abs(dh))}`;
}
const roiOf = (v: readonly MeasuredBox[], pad = 0.01): Roi | null => {
  const at = (n: number) => +clamp(n).toFixed(4), r: Roi = [at(Math.min(...v.map((b) => b.x)) - pad), at(Math.min(...v.map((b) => b.y)) - pad), at(Math.max(...v.map((b) => b.x + b.w)) + pad), at(Math.max(...v.map((b) => b.y + b.h)) + pad)]; return r[2] > r[0] && r[3] > r[1] ? r : null;
};
const over = (a: MeasuredBox, b: MeasuredBox) => Math.min(a.x + a.w, b.x + b.w) > Math.max(a.x, b.x) && Math.min(a.y + a.h, b.y + b.h) > Math.max(a.y, b.y);

const hull = (v: readonly MeasuredBox[]): MeasuredBox => { const x = Math.min(...v.map((b) => b.x)), y = Math.min(...v.map((b) => b.y)); return { x, y, w: Math.max(...v.map((b) => b.x + b.w)) - x, h: Math.max(...v.map((b) => b.y + b.h)) - y }; };
function regroupsOf(s: MeasuredShot, frameMs: number): Map<string, Regroup> {
  const out = new Map<string, Regroup>(), of = (id: string) => { let r = out.get(id); if (!r) out.set(id, (r = { at: [] })); return r; }, near = (a: number, b: number) => Math.abs(a - b) <= frameMs * 1.6;
  const inside = (a: MeasuredBox, b: MeasuredBox) => a.x >= b.x - 0.01 && a.y >= b.y - 0.01 && a.x + a.w <= b.x + b.w + 0.01 && a.y + a.h <= b.y + b.h + 0.01;
  for (const p of s.parts) p.boxes.forEach((now, i) => {
    const was = p.boxes[i - 1]; if (!was || !near(was.t, now.t) || gap(was, now) < 0.01) return;
    // The new box is the old one and the box of a part that just ended, together; or the other way round.
    for (const [small, big, end] of [[was, now, "into"], [now, was, "from"]] as const) {
      if (!inside(small, big)) continue; const others = s.parts.flatMap((o) => { const b = end === "into" ? o.boxes.at(-1)! : o.boxes[0]!; return o !== p && near(b.t, small.t) && inside(b, big) && !inside(b, small) ? [{ o, b }] : []; });
      if (others.length && gap(hull([small, ...others.map((x) => x.b)]), big) < 0.01) { of(p.id).at.push(now.t); for (const { o } of others) of(o.id)[end] = true; }
    }
  });
  return out;
}

/** The times at which the measuring did not see a part whole, or could not tell whether it was there. */
function unreadOf(p: MeasuredPart, s: MeasuredShot, frameMs: number, window: Roi, joined?: Regroup): { startMs: number; endMs: number }[] {
  const out: { startMs: number; endMs: number }[] = [], half = frameMs * 0.5, first = p.boxes[0]!, last = p.boxes.at(-1)!, put = (startMs: number, endMs: number) => { if (endMs > startMs) out.push({ startMs: Math.max(0, startMs), endMs }); };
  for (const b of p.boxes) {
    const w = Math.min(window[2], b.x + b.w) - Math.max(window[0], b.x), h = Math.min(window[3], b.y + b.h) - Math.max(window[1], b.y);
    if (b.how === "covered" || b.opacity < FAINT || (w < b.w - 1e-6 && w < SLIVER) || (h < b.h - 1e-6 && h < SLIVER)) put(b.t - half, b.t + half);
  }
  // Lost for a moment, then found again in the same place.
  p.boxes.forEach((b, i) => { const a = p.boxes[i - 1]; if (a && b.t - a.t > frameMs * 1.6 && b.t - a.t <= SMALL_HOLE && gap(a, b) < 0.1) put(a.t + half, b.t - half); });
  for (const m of p.moves) if (m.changes.includes("opacity")) { if (m.kind === "enter") put(m.startMs - half, first.t - half); if (m.kind === "exit") put(last.t + half, m.settleMs + half); }
  if (p.startsBy === "splits" || joined?.from) put(s.startMs, first.t - half); if (p.endsBy === "merges" || joined?.into) put(last.t + half, s.endMs);
  // It was first seen, or last seen, while something else moved over the same place. It may have been there all along.
  const others = s.parts.filter((o) => o !== p), busy = (t: number, box: MeasuredBox) => others.flatMap((o) => o.moves.filter((m) => m.startMs - half <= t && m.settleMs + half >= t && over(o.boxes.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a)), box)));
  if (p.startsBy === "appears" && !p.moves.some((m) => m.kind === "enter")) for (const m of busy(first.t, first)) put(m.startMs - half, first.t - half);
  if (p.endsBy === "disappears" && !p.moves.some((m) => m.kind === "exit")) for (const m of busy(last.t, last)) put(last.t + half, m.settleMs + half);
  // A card of a row is measured while a good piece of it shows. By the row's own numbers more of it may stand at the edge of its window.
  const row = s.cardRow, card = row?.parts.indexOf(p.id) ?? -1;
  if (row && card >= 0) for (const [t, offset] of row.offset) {
    if (t >= first.t - half && t <= last.t + half) continue;
    // The row's numbers have the card's own place in them: read back from a frame in which it was measured.
    const known = row.offset.find(([u]) => Math.abs(u - first.t) <= half)?.[1], unit = known === undefined ? null : unitOf(row, first) + known; if (unit === null) { put(t - half, t + half); continue; }
    const u = unit - offset, size = 1 / (1 + row.depth * Math.abs(u)), c = row.x + row.spacing * u * size, w = middle(p.boxes.filter((b) => !b.how || b.how === "model").map((b) => b.w / b.h)) * row.height * size;
    if (Math.min(row.window[1], c + w / 2) - Math.max(row.window[0], c - w / 2) > -0.02) put(t - half, t + half);
  }
  const merged: typeof out = []; for (const u of out.sort((a, b) => a.startMs - b.startMs)) { const l = merged.at(-1); if (l && u.startMs <= l.endMs + frameMs * 0.1) l.endMs = Math.max(l.endMs, u.endMs); else merged.push(u); } return merged;
}
/** Where a card stands in its row, counted in cards from the middle. */
function unitOf(row: NonNullable<MeasuredShot["cardRow"]>, b: MeasuredBox): number { const at = (b.x + b.w / 2 - row.x) / row.spacing; return at / Math.max(0.05, 1 - row.depth * Math.abs(at)); }

/** The larger part that a hairline runs along with, touching it all the time, as the rim of a card's shadow does. */
function rimOf(p: MeasuredPart, s: MeasuredShot): string | null {
  if (p.kind === "text" || p.boxes.length < LEAST_SAMPLES || !p.boxes.every((b) => Math.min(b.w, b.h) < SLIVER && Math.max(b.w, b.h) > 3 * Math.min(b.w, b.h))) return null;
  const host = s.parts.find((o) => {
    if (o === p) return false; const at = new Map(o.boxes.map((b) => [b.t, b])), pairs = p.boxes.flatMap((b) => { const h = at.get(b.t); return h ? [[b, h] as const] : []; }); if (pairs.length < p.boxes.length * 0.9) return false;
    const edges = (x: MeasuredBox) => [x.x, x.y, x.x + x.w, x.y + x.h], off = pairs.map(([x, h]) => { const e = edges(h); return edges(x).map((v, i) => v - e[i]!); }), usual = [0, 1, 2, 3].map((i) => middle(off.map((o) => o[i]!)));
    // At its edge, not on it: a line drawn on a card is a part of its own.
    const touches = usual[0]! < 0.01 + middle(pairs.map(([, h]) => h.w)) && usual[1]! < 0.01 + middle(pairs.map(([, h]) => h.h)), onEdge = Math.min(Math.abs(usual[1]!), Math.abs(usual[3]!)) < SLIVER || Math.min(Math.abs(usual[0]!), Math.abs(usual[2]!)) < SLIVER;
    return touches && onEdge && pairs.every(([x, h]) => x.w * x.h < h.w * h.h * 0.25) && off.filter((o) => o.every((v, i) => Math.abs(v - usual[i]!) < SLIVER)).length >= off.length * 0.9;
  }); return host?.id ?? null;
}

const windowOfCard = (p: MeasuredPart, s: MeasuredShot): Roi => (s.cardRow?.parts.includes(p.id) ? [clamp(s.cardRow.window[0]), 0, clamp(s.cardRow.window[1]), 1] : [0, 0, 1, 1]);
/** Before and after a regrouping a part stands for other things, so each stretch in between is a part of its own. */
const stretchesOf = (p: MeasuredPart, joined?: Regroup): MeasuredSample[][] => { const cuts = [-Infinity, ...(joined?.at ?? []), Infinity]; return cuts.slice(1).map((end, i) => p.boxes.filter((b) => b.t >= cuts[i]! && b.t < end)); };
const stretchOf = (p: MeasuredPart, boxes: MeasuredSample[], before: boolean, after: boolean, frameMs: number): MeasuredPart => ({ ...p, boxes, moves: p.moves.filter((m) => m.startMs >= boxes[0]!.t - frameMs && m.settleMs <= boxes.at(-1)!.t + frameMs), ...(before ? { startsBy: "splits" as const } : {}), ...(after ? { endsBy: "merges" as const } : {}) });
const samplesOf = (v: readonly MeasuredSample[]): BoxSample[] => v.map(({ how, ...b }) => { const x = Math.max(-1, b.x), y = Math.max(-1, b.y); return { ...b, x, y, w: Math.min(3, b.x + b.w - x), h: Math.min(3, b.y + b.h - y) }; });

function planPart(whole: MeasuredPart, s: MeasuredShot, frameMs: number, joined?: Regroup): Planned | string {
  const stretches = stretchesOf(whole, joined), long = stretches.reduce((a, b) => (b.length > a.length ? b : a)), k = stretches.indexOf(long), first = long[0], end = long.at(-1);
  const p: MeasuredPart = stretches.length > 1 && first && end ? stretchOf(whole, long, k > 0, k < stretches.length - 1, frameMs) : whole;
  if (p.boxes.length < LEAST_SAMPLES || p.boxes.at(-1)!.t - p.boxes[0]!.t < LEAST_MS) return "seen too briefly to follow";
  const window = windowOfCard(p, s), unread = unreadOf(p, s, frameMs, window, joined), limits: BoxLimits = { window, ...(unread.length ? { unread } : {}) };
  const boxes = samplesOf(p.boxes), seen = withinLimits(boxes, limits);
  if (seen.length < LEAST_SAMPLES) return "covered or faint nearly all the time it shows";
  const path = pathOf(seen, frameMs), inside = { startMs: s.startMs + 0.01, endMs: s.endMs - 0.01 }, times = s.parts.length ? Array.from({ length: Math.floor((s.endMs - s.startMs) / frameMs) + 1 }, (_, i) => s.startMs + i * frameMs) : []; let small = 0, unclear = 0, far = 0;
  let moves: ScoreMove[] = [];
  for (const [a, b] of path.runs) {
    const run = seen.filter((x) => x.t >= a && x.t <= b); if (run.length < 2) continue;
    for (const e of burstsOf(travel(run))) {
      const from = run.findLast((x) => x.t <= e.start + 0.01) ?? run[0]!, to = run.find((x) => x.t >= e.end - 0.01) ?? run.at(-1)!, part = run.filter((x) => x.t >= from.t && x.t <= to.t), most = part.reduce((m, x) => (gap(from, x) > gap(from, m) ? x : m), from), size = gap(from, most);
      // A tiny jump from one frame to the next may just as well be a neighbour taking over, such as the next dot of a pager.
      if (size < LEAST_TRAVEL || (size < TOLERANCE_POSITION && to.t - from.t < frameMs * 1.5)) { if (size > 0.004) small++; continue; }
      // Told from the whole box, not from the piece of it in the window.
      const at = (x: BoxSample) => boxes.find((b) => b.t === x.t) ?? x; far += size; moves.push({ what: gap(from, to) < size / 2 ? `${moveWords(at(from), at(most))} and back` : moveWords(at(from), at(to)), startMs: e.start, endMs: e.end });
    }
  }
  const fade = burstsOf(fades(boxes, pathOf(boxes, frameMs), times));
  for (const m of p.moves) {
    if (!m.changes.includes("opacity") || Math.abs(m.to.opacity - m.from.opacity) < LEAST_FADE) continue;
    const e = fade.find((f) => f.start < m.settleMs && f.end > m.startMs); if (!e || e.end - e.start < frameMs) { unclear++; continue; }
    if (!moves.some((x) => x.by && x.startMs === e.start)) { moves.push({ what: m.to.opacity > m.from.opacity ? "fades in" : "fades out", startMs: e.start, endMs: e.end, by: "opacity" }); far += 0.1; }
  }
  // Every listed move must be one the reference's own boxes can time, or it would stand in the way of every render.
  for (let again = true; again;) {
    moves.sort((a, b) => a.startMs - b.startMs); const bad = moves.findIndex((m, i) => { const own = m.by ? boxes : seen, r = scoreBoxMove(own, own, moves, i, inside, inside, { ref: times, got: times }); return r.status !== "pass" || !inTime(r.ref.start - m.startMs) || !inTime(r.ref.end - m.endMs); });
    if ((again = bad >= 0)) { moves.splice(bad, 1); unclear++; }
  }
  moves = moves.map((m) => ({ ...m, startMs: +m.startMs.toFixed(1), endMs: +m.endMs.toFixed(1) }));
  const extra: ScorePart[] = [], during = (a: number, b: number) => p.boxes.filter((x) => x.t >= a - frameMs && x.t <= b + frameMs), luma = (c: readonly [number, number, number]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  // Its box tells nothing about these, so they are read from the pixels in it.
  const colours = (p.recolors ?? []).filter((c) => Math.abs(luma(c.from) - luma(c.to)) >= 12 && !p.moves.some((m) => m.startMs < c.endMs && m.settleMs > c.startMs)), at = roiOf(colours.flatMap((c) => during(c.startMs, c.endMs)), 0);
  if (at) extra.push({ name: `${p.id}: colour`, kind: p.kind, shot: s.id, roi: at, method: "energy", moves: colours.map((c) => ({ what: "changes colour", startMs: c.startMs, endMs: c.endMs })) });
  if (whole.letters?.length) {
    // With a rest between two words each word is a move of its own.
    const runs: ScoreMove[] = []; for (const l of [...whole.letters].sort((a, b) => a.firstMs - b.firstMs)) { const r = runs.at(-1); if (r && l.firstMs - r.endMs <= frameMs * 2.5) r.endMs = Math.max(r.endMs, l.settleMs); else runs.push({ what: "", startMs: l.firstMs, endMs: l.settleMs }); }
    const roi = roiOf(whole.letters.map((l) => l.to), 0), moves = runs.filter((r) => r.endMs > r.startMs).map((r, i, all) => ({ ...r, what: all.length > 1 ? `letters arrive, ${i + 1} of ${all.length}` : "letters arrive one after another" })); if (roi && moves.length) extra.push({ name: `${p.id}: letters`, kind: p.kind, shot: s.id, roi, method: "energy", moves });
  }
  const area = middle(p.boxes.map((b) => Math.min(1, b.w) * Math.min(1, b.h)));
  return { part: p, boxes, limits, moves, extra, small, unclear, regrouped: stretches.length > 1, weight: (far + 0.1 * extra.length + (0.02 * (p.boxes.at(-1)!.t - p.boxes[0]!.t)) / (s.endMs - s.startMs)) * Math.sqrt(area) };
}

/** Where a slot is, and when. Film in a part that travels, or goes and comes back, hides only the place it is at, or anything could stand where it was. */
function filmOf(x: MeasuredShot["slots"][number], s: MeasuredShot, frameMs: number): Pick<ScorePlan["footage"][number], "box" | "startMs" | "endMs">[] {
  const out: { box: MeasuredBox; least: number; startMs: number; endMs: number }[] = [], own = s.parts.find((p) => p.id === x.part);
  for (const { t, x: left, y, w, h } of own?.boxes ?? []) {
    const box = { x: left, y, w, h }, at = out.at(-1), both = at && hull([at.box, box]), least = Math.min(at?.least ?? Infinity, w * h), endMs = Math.min(t + frameMs, s.endMs);
    if (at && both && t - at.endMs <= frameMs * 0.6 && both.w * both.h <= FILM_SPREAD * least) Object.assign(at, { box: both, least, endMs }); else out.push({ box, least, startMs: t, endMs });
  }
  return out.length ? out.map(({ least: _, ...f }) => f) : [{ box: x.box, startMs: x.startMs, endMs: x.endMs }];
}

/** One measured part, or one stretch of it between two regroupings, with the times at which it was not seen whole. */
export interface ReadPart { id: string; kind: MeasuredPart["kind"]; boxes: BoxSample[]; limits: BoxLimits }
/** Every part of a measurement with what is known about its boxes. The render is read with this, by the same rules as the reference. */
export function readParts(m: Measurement): ReadPart[] {
  const frameMs = m.source.frameMs;
  return m.shots.flatMap((s) => {
    const joined = regroupsOf(s, frameMs);
    return s.parts.flatMap((p): ReadPart[] => {
      const all = stretchesOf(p, joined.get(p.id)); return all.flatMap((boxes, i): ReadPart[] => {
        if (!boxes.length) return []; const piece = all.length > 1 ? stretchOf(p, boxes, i > 0, i < all.length - 1, frameMs) : p, unread = unreadOf(piece, s, frameMs, windowOfCard(p, s), joined.get(p.id));
        return [{ id: all.length > 1 ? `${p.id}#${i + 1}` : p.id, kind: p.kind, boxes: samplesOf(boxes), limits: unread.length ? { unread } : {} }];
      });
    });
  });
}

/**
 * What to score a render against, worked out from the measurement alone: the parts that move most, each with its boxes and
 * the moves those boxes can time. Nothing is dropped without a line in \`leftOut\`.
 */
export function scorePlan(m: Measurement): ScorePlan {
  const frameMs = m.source.frameMs, parts: ScorePart[] = [], reference: Record<string, BoxSample[]> = {}, limits: Record<string, BoxLimits> = {}, gaps: ScoreGap[] = m.shots.flatMap((s) => s.unmeasured), leftOut: LeftOut[] = [], footage: ScorePlan["footage"] = [], left = { parts: PLAN_LIMITS.parts, moves: PLAN_LIMITS.moves };
  const made = m.shots.map((s) => {
    const kept: Planned[] = [], out = new Map<string, string[]>(), joined = regroupsOf(s, frameMs);
    for (const p of s.parts) { const r = rimOf(p, s) ? "a hairline along the edge of a larger part, which it never leaves, such as the rim of its shadow" : planPart(p, s, frameMs, joined.get(p.id)); if (typeof r === "string") out.set(r, [...(out.get(r) ?? []), p.id]); else kept.push(r); }
    for (const [reason, ids] of out) leftOut.push({ shot: s.id, parts: ids, what: `${ids.length} part${ids.length > 1 ? "s" : ""}`, reason });
    return { s, kept: kept.sort((a, b) => b.weight - a.weight) };
  });
  // One part of every shot comes first, then the parts that move most, whatever shot they are in.
  const first = new Set(made.flatMap(({ kept }) => kept.slice(0, 1))), chosen = new Set(made.flatMap(({ kept }) => kept.slice(0, PLAN_LIMITS.partsPerShot)).sort((a, b) => Number(first.has(b)) - Number(first.has(a)) || b.weight - a.weight).slice(0, left.parts));
  for (const { s, kept } of made) {
    for (const x of s.slots) {
      for (const [i, f] of filmOf(x, s, frameMs).entries()) {
        const roi = roiOf([f.box], 0); if (!roi) continue; footage.push({ shot: s.id, id: x.id, ...f });
        const whole = f.startMs <= s.startMs + frameMs && f.endMs >= s.endMs - frameMs; parts.push({ name: `${x.id}: footage${i ? `, place ${i + 1}` : ""}`, kind: "footage", shot: s.id, roi, method: "energy", moves: [], ...(whole ? {} : { during: [f.startMs, f.endMs] as [number, number] }) });
      }
    }
    const over = kept.filter((p) => !chosen.has(p)), names = (v: Planned[]) => v.map((p) => p.part.id); let moves = Math.min(PLAN_LIMITS.movesPerShot, left.moves); const untimed: Planned[] = [];
    if (over.length) leftOut.push({ shot: s.id, parts: names(over), what: `${over.length} part${over.length > 1 ? "s" : ""} with ${over.reduce((n, p) => n + p.moves.length, 0)} moves`, reason: "they move less than the ones listed, and the list is kept short" });
    for (const p of kept) {
      if (!chosen.has(p)) continue; const key = `${s.id}/${p.part.id}`, listed = p.moves.length <= moves ? p.moves : []; if (!listed.length && p.moves.length) untimed.push(p); moves -= listed.length; left.moves -= listed.length;
      const roi = roiOf(withinLimits(p.boxes, p.limits)) ?? roiOf(p.boxes)!; parts.push({ name: p.part.id, kind: p.part.kind, shot: s.id, roi, method: "box", moves: listed }, ...p.extra); reference[key] = p.boxes; limits[key] = p.limits;
    }
    const say = (v: Planned[], n: number, what: string, reason: string) => { if (v.length) leftOut.push({ shot: s.id, parts: names(v), what: `${n} ${what}${n > 1 ? "s" : ""}`, reason }); }, mine = kept.filter((p) => chosen.has(p)), small = mine.filter((p) => p.small), unclear = mine.filter((p) => p.unclear);
    say(untimed, untimed.reduce((n, p) => n + p.moves.length, 0), "move", "the list is kept short; the path of these parts is still checked, but not when each move starts and settles");
    const pieces = mine.filter((p) => p.regrouped); say(pieces, pieces.length, "part", "the measuring joined or cut its pieces on the way; only its longest stretch is followed");
    say(small, small.reduce((n, p) => n + p.small, 0), "small move", `they travel under ${LEAST_TRAVEL * 100}% of the frame, or jump under ${TOLERANCE_POSITION * 100}% in one frame, too little to time; the path is still checked`);
    say(unclear, unclear.reduce((n, p) => n + p.unclear, 0), "move", "their start or settle cannot be read from the measured boxes; the path is still checked");
    if (s.camera.moving && !s.slots.length) s.camera.spans.forEach((c, i) => { if (c.endMs > c.startMs) parts.push({ name: `camera ${i + 1}`, shot: s.id, roi: [0, 0, 1, 1], method: "energy", moves: [{ what: "the whole picture moves", startMs: c.startMs, endMs: c.endMs }] }); });
    if (s.kind === "unclear" && !s.unmeasured.some((g) => g.startMs !== undefined || g.box)) gaps.push({ what: `shot ${s.id}`, reason: "the measuring could not tell what it is made of", startMs: s.startMs, endMs: s.endMs });
    // A shot with nothing to follow is still a picture that has to stay as it is.
    else if (!s.parts.length && !s.slots.length && !s.camera.moving) parts.push({ name: "whole picture", shot: s.id, roi: [0, 0, 1, 1], method: "energy", moves: [] });
  }
  const shots = m.shots.map((s) => ({ id: s.id, startMs: s.startMs, endMs: s.endMs })).filter((s) => s.endMs > s.startMs);
  return { manifest: { ...(shots.length ? { shots } : {}), parts }, boxes: { reference, limits }, gaps, footage, leftOut };
}
