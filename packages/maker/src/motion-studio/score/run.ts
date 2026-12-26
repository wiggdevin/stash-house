import { stat } from "node:fs/promises";
import { openVideo, sizeFor, streamFrames, type DecodeOptions, type VideoSource } from "../measure/decode";
import { isWriting } from "./names";
import { boxAt, inDoubt, pathOf, scoreBoxMove, scorePositions, withinLimits, type BoxPosition } from "./boxes";
import { scoreCuts } from "./cuts";
import { readGuided, type Answer, type Question } from "./guided";
import type { Axis } from "./ink";
import { inTime, likenessAt, listed, lookSpans, regionReader, SAME, SCORE_WIDTH, scoreMove, TOLERANCE_MS, TOLERANCE_POSITION, type Bounds, type Mask, type RegionTrace } from "./energy";
import { BoxLimitsSchema, partKey, PartBoxListsSchema, ReusedSchema, ScoreManifestSchema, type BoxLimits, type BoxSample, type Reused, type ScoreManifest, type ScorePart } from "./manifest";
import { lookAt, SAME_LOOK } from "./looks";
import { checkFrames, hull, type Area, type Diff } from "./residual";
import { ssim } from "./ssim";
import { BY_EYE, areaLine, instructionFor, where } from "./words";

/** Something the measuring step could not read. With a time or a place it keeps the verdict from being a clean pass; without either it is passed on as a note. */
export interface ScoreGap { what: string; reason: string; startMs?: number; endMs?: number; box?: { x: number; y: number; w: number; h: number } }
export interface ScoreInput {
  /** Absolute paths. */
  reference: string; render: string;
  manifest: ScoreManifest;
  /** Tracked boxes of the reference by part key (`partKey`), for parts scored by box. The render's own boxes are only taken by `scorePage`, from the page being scored: boxes given here for it are not used, as nothing ties them to this file. */
  boxes?: { reference: Record<string, BoxSample[]>; render?: Record<string, BoxSample[]>; /** By part key, where the reference boxes are not whole. */ limits?: Record<string, BoxLimits> };
  reused?: Reused[];
  /** What the measuring step left open. `gapsOf(measurement)` gives this. */
  gaps?: readonly ScoreGap[];
  /** Score these shots only. Parts outside them are not in the result at all. */
  shots?: string[];
}
export type RowStatus = "pass" | "miss" | "unmeasured" | "excluded";
/** not_fully_measured: nothing was found wrong, but part of what was asked for could not be checked. */
export type ScoreVerdict = "pass" | "miss" | "not_fully_measured";
export interface ScoreRow {
  part: string; shot: string | null; what: string; method: ScorePart["method"]; status: RowStatus; why: string;
  listedMs: [number, number]; refMs?: [number, number]; startOffMs?: number; endOffMs?: number; changeRatio?: number; likeness?: [number, number, number]; brokenAt?: number; position?: BoxPosition;
  /** Set when the boxes of the two videos could not decide it and the picture itself was read, with the reference's part as the guide. */
  read?: "picture";
}
export interface ScoreArea extends Area { /** Listed parts it lies on. */ parts: string[]; shot: string | null }
export interface ScoreResult {
  version: 2;
  tolerance: { ms: number; position: number };
  verdict: ScoreVerdict;
  /** True only for the verdict "pass". */
  pass: boolean;
  counts: Record<RowStatus, number>;
  gates: { duration: { ok: boolean; referenceMs: number; renderMs: number }; shape: { ok: boolean; reference: string; render: string } };
  rows: ScoreRow[];
  /** Everything in one video that the other does not have within the tolerances, listed or not, largest first. What lies on film is told by its row, or as a gap. */
  areas: ScoreArea[];
  /** The whole-frame check. `excluded` is the share of all compared pixels that lie on declared footage or reused pixels, where a difference is no fault but no match either. */
  frame: { checked: boolean; frames: number; excluded: number; cut: boolean };
  /** open: keeps the verdict from passing. excluded: lies wholly in declared footage or reused pixels. note: names no time or place. */
  gaps: (ScoreGap & { status: "open" | "excluded" | "note" })[];
  shots: { id: string; verdict: ScoreVerdict; pass: boolean; counts: Record<RowStatus, number>; areas: number }[];
  /** One plain correction per fault. */
  instructions: string[];
  /** How alike whole frames are in the middle of each move. Never decides a pass. */
  diagnostics: { ssim: { t: number; value: number | null }[] };
}

/** Why the picture does not settle it either. */
function unsure(r: ScoreRow, [all, first, last]: readonly Answer[]): string {
  if (!all) return "the reference has no place for it at that time"; if (!r.what && !all.stands) return "it hardly stands out from what is around it, so the picture does not tell where it is";
  const open = (x?: Answer) => !!x && x.time !== "right" && !x.same, [x, at] = open(all) ? [all, ""] : open(first) ? [first!, "at its start "] : [last ?? all, "at its end "]; return `${at}${x.why ?? "the picture alone does not tell when or where it is"}`;
}
/** The axes along which a box goes or changes. */
const travels = (v: readonly BoxSample[]): readonly Axis[] => { const goes = (of: (s: BoxSample) => number) => Math.max(...v.map(of)) - Math.min(...v.map(of)) > TOLERANCE_POSITION / 2, along = ([["x", "w"], ["y", "h"]] as const).filter(([at, size]) => goes((s) => s[at]) || goes((s) => s[at] + s[size])).map(([at]) => at); return along; };
const CUT_SPIKE = 3, TOLD = 8, count = (rows: readonly ScoreRow[]) => { const c: Record<RowStatus, number> = { pass: 0, miss: 0, unmeasured: 0, excluded: 0 }; for (const r of rows) c[r.status]++; return c; };
const r2 = (n: number) => +n.toFixed(2);
const nearestFrame = (times: readonly number[], ms: number) => { let k = 0; for (let f = 1; f < times.length; f++) if (Math.abs(times[f]! - ms) < Math.abs(times[k]! - ms)) k = f; return k; };

interface Reading { parts: Map<ScorePart, RegionTrace>; whole: RegionTrace; stills: Map<number, Uint8Array>; width: number; height: number }
async function readVideo(video: VideoSource, parts: readonly { part: ScorePart; from: number; to: number; spans: readonly (readonly [number, number])[] }[], stillsAt: readonly number[], reused: readonly Reused[], until: number, opts: DecodeOptions): Promise<Reading> {
  const size = sizeFor(video, SCORE_WIDTH), whole = regionReader(size, video.times, [0, 0, 1, 1]);
  const readers = parts.map((p) => regionReader(size, video.times, p.part.roi, reused, p.from, p.to, p.spans)), want = new Map<number, number[]>(), stills = new Map<number, Uint8Array>();
  for (const t of stillsAt) { const f = nearestFrame(video.times, t); want.set(f, [...(want.get(f) ?? []), t]); }
  let before: Uint8Array | null = null;
  for await (const f of streamFrames(video, { width: size.w, height: size.h, pix: "gray" }, opts)) {
    if (f.timeMs > until) break;
    whole.read(f.index, f.data, before); for (const r of readers) r.read(f.index, f.data, before);
    for (const t of want.get(f.index) ?? []) stills.set(t, f.data);
    before = f.data;
  }
  return { parts: new Map(parts.map((p, i) => [p.part, readers[i]!.trace])), whole: whole.trace, stills, width: size.w, height: size.h };
}

/** The render's own cut near a shot's edge, so a cut one frame off does not spill into the moves beside it. Only where the reference cuts too. */
function ownCut(ref: RegionTrace, got: RegionTrace, ms: number): number {
  const at = nearestFrame(ref.times, ms); if (!at || ref.change[at]! < CUT_SPIKE) return ms;
  // A busy frame beside the cut may change more than the cut itself, so a cut in the same place comes first.
  const same = nearestFrame(got.times, ms); if (same && inTime(got.times[same]! - ms) && got.change[same]! >= Math.max(CUT_SPIKE, ref.change[at]! / 2)) return got.times[same]!;
  let best = -1; for (let f = 1; f < got.times.length; f++) if (inTime(got.times[f]! - ms) && (best < 0 || got.change[f]! > got.change[best]!)) best = f;
  return best > 0 && got.change[best]! >= CUT_SPIKE ? got.times[best]! : ms;
}

/** A part that should not change is compared at every frame, so a flash between two samples cannot hide. */
function stillRow(ref: RegionTrace, got: RegionTrace, b: Bounds): Partial<ScoreRow> & Pick<ScoreRow, "status" | "why"> {
  let low = 1, at = 0, n = 0, hidden = 0;
  for (let f = 0; f < ref.times.length; f++) { const t = ref.times[f]!; if (t < b.startMs || t >= b.endMs || !ref.looks[f]) continue; if (ref.left[f]! < 0.1) { hidden++; continue; } n++; const v = likenessAt(ref, got, t); if (v < low) { low = v; at = t; } }
  if (!n) return hidden ? { status: "excluded", why: "this region is filled with pixels reused from the reference" } : { status: "unmeasured", why: "no frame of the reference falls in this span" };
  return low >= SAME ? { status: "pass", why: "", likeness: [low, low, low] } : { status: "miss", why: "looks", likeness: [low, low, low], brokenAt: at };
}

const within = (times: readonly number[], b?: Bounds) => (b ? times.filter((t) => t >= b.startMs && t <= b.endMs) : times);
const inMask = (m: Mask, box: ScoreGap["box"], a: number, b: number) => { const { x, y, w, h } = box ?? { x: 0, y: 0, w: 1, h: 1 }, e = 0.005; return m.roi[0] <= x + e && m.roi[1] <= y + e && m.roi[2] >= x + w - e && m.roi[3] >= y + h - e && m.startMs <= a + TOLERANCE_MS && m.endMs >= b - TOLERANCE_MS; };

/** A gap of a single frame has no length, and still lies in the span it starts. */
const gapIn = (g: Pick<ScoreGap, "startMs" | "endMs">, s: Bounds) => { const a = g.startMs ?? 0, b = g.endMs ?? Infinity; return a < s.endMs && (b > s.startMs || a >= s.startMs); };

/** Writing the render over the reference would hold it against itself, and lose the original. */
export async function keepApart(reference: string, out: string): Promise<null> {
  const [a, b] = await Promise.all([reference, out].map((p) => stat(p).catch(() => null))); if (a && b && a.ino === b.ino && a.dev === b.dev) throw new Error("the render cannot be written over the reference"); return null;
}

const ON_FILM = `it lies on film that is not the same in the two videos, ${BY_EYE}`, UNLIKE = `close by it does not look the same in the two videos: the words or their lettering may be another, ${BY_EYE}`;
/** A difference has to cover this much of a part before it speaks against the part's own row. A smaller one is told as what it is. */
const TOUCH = 0.1;
/**
 * The whole score. `captured` holds the render's own boxes when they were taken from that render in this same run.
 * `measured` is given when they were measured from its pixels, with the reason, by part key, why a pair may not stand for the
 * same thing. Measuring cuts even two encodes of one video into different pieces now and then, so there a row that is off is
 * held against the picture: it passes where the picture is shown to be right, misses where it is wrong, and else is not measured.
 */
export async function scoreRun(input: ScoreInput, captured: Record<string, BoxSample[]> | null, opts: DecodeOptions & { until: number }, measured?: Readonly<Record<string, string>>, /** Is told where the pictures differ, frame by frame. */ differs?: (d: Diff) => void, /** The parts that are lettering in the spec, whatever the measuring took them for, and whether the spec has a part for each. */ lettering?: ReadonlyMap<string, boolean>): Promise<ScoreResult> {
  const manifest = ScoreManifestSchema.parse(input.manifest), reused = (input.reused ?? []).map((r) => ReusedSchema.parse(r)), refBoxes = PartBoxListsSchema.parse(input.boxes?.reference ?? {}), gotBoxes = captured && PartBoxListsSchema.parse(captured);
  const ref = await openVideo(input.reference, opts), got = await openVideo(input.render, opts);
  const shots = (manifest.shots ?? []).map((s, i, v) => ({ id: s.id, startMs: ref.times[nearestFrame(ref.times, s.startMs)]!, endMs: i === v.length - 1 && s.endMs >= ref.times.at(-1)! ? Infinity : ref.times[nearestFrame(ref.times, s.endMs)]! }));
  const unknown = input.shots?.find((id) => !shots.some((s) => s.id === id));
  if (unknown !== undefined) throw new Error(`no shot is called ${unknown}`);
  if (input.shots && !input.shots.length) throw new Error("no shot was asked for");
  const shotAt = (ms: number) => shots.find((s) => ms >= s.startMs && ms < s.endMs)?.id ?? null, wanted = (id: string | null) => !input.shots || (id !== null && input.shots.includes(id)), asked = shots.filter((s) => wanted(s.id));
  const byId = new Map(shots.map((s) => [s.id, s])), slack = 700, spans: Bounds[] = input.shots ? asked : [{ startMs: 0, endMs: Infinity }], end = Math.max(...spans.map((s) => s.endMs)), until = end + slack;

  // Gates: length and shape. A render of single shots only has to reach the end of the last one asked for.
  const lengthOk = Number.isFinite(end) ? got.durationMs >= end - TOLERANCE_MS : inTime(got.durationMs - ref.durationMs), k = got.width / ref.width, shapeOk = Math.abs(got.height * ref.width - ref.height * got.width) <= (1 + k) * Math.max(ref.width, ref.height) + 1e-6;
  const gates: ScoreResult["gates"] = { duration: { ok: lengthOk, referenceMs: Math.round(ref.durationMs), renderMs: Math.round(got.durationMs) }, shape: { ok: shapeOk, reference: `${ref.width}x${ref.height}`, render: `${got.width}x${got.height}` } };

  const parts = manifest.parts.map((part) => ({ part, shot: part.shot === undefined ? undefined : byId.get(part.shot), moves: listed(part.moves) })).filter((p) => (p.shot ? wanted(p.shot.id) : !input.shots || !p.moves.length || p.part.method === "box" || p.moves.some((m) => wanted(shotAt((m.startMs + m.endMs) / 2)))));
  const pixels = parts.filter((p) => p.part.method !== "box" && p.part.kind !== "footage").map((p) => ({ part: p.part, from: (p.shot?.startMs ?? -Infinity) - slack, to: (p.shot?.endMs ?? Infinity) + slack, spans: p.moves.length ? lookSpans(p.moves) : [[(p.shot?.startMs ?? spans[0]!.startMs) - 100, (p.shot?.endMs ?? end) + 100] as const] }));
  const mids = [...new Set(parts.flatMap((p) => p.moves.map((m) => Math.round((m.startMs + m.endMs) / 2))))].sort((a, b) => a - b), step = Math.max(1, Math.ceil(mids.length / 48)), stillsAt = mids.filter((_, i) => i % step === 0);
  const masks: Mask[] = [...reused, ...parts.filter((p) => p.part.kind === "footage").map((p): Mask => { const own = refBoxes[partKey(p.part)], path = own?.length ? pathOf(own, ref.frameMs) : null; return { roi: p.part.roi, startMs: p.part.during?.[0] ?? p.shot?.startMs ?? 0, endMs: p.part.during?.[1] ?? p.shot?.endMs ?? Infinity, ...(path ? { at: (t: number) => boxAt(path, t) } : {}) }; })];
  const a = await readVideo(ref, pixels, stillsAt, reused, until, opts), b = await readVideo(got, pixels, stillsAt, reused, until, opts);
  // A picture of another shape has no place to compare, so only the gate speaks then.
  const check = shapeOk ? await checkFrames({ ref, got, masks, spans }, opts) : { areas: [], film: [], excluded: 0, frames: 0, cut: false, diff: null };
  if (check.diff) differs?.(check.diff);

  const rows: ScoreRow[] = [], covered = (s: BoxSample) => reused.some((m) => inMask({ ...m, startMs: m.startMs - TOLERANCE_MS, endMs: m.endMs + TOLERANCE_MS }, s, s.t, s.t) && s.t >= m.startMs && s.t <= m.endMs);
  for (const { part, shot, moves } of parts) {
    const base = { part: part.name, method: part.method }, last = Math.min(ref.durationMs, got.durationMs);
    const inside: Bounds | undefined = shot && { startMs: shot.startMs + 0.01, endMs: shot.endMs - 0.01 }, gotInside: Bounds | undefined = shot && { startMs: ownCut(a.whole, b.whole, shot.startMs) + 0.01, endMs: (Number.isFinite(shot.endMs) ? ownCut(a.whole, b.whole, shot.endMs) : Infinity) - 0.01 };
    // A part without a shot is judged in every shot it crosses, so one shot's fault is not filed under another.
    const over: { id: string | null; startMs: number; endMs: number }[] = shot ? [shot] : shots.length ? asked : [{ id: null, startMs: 0, endMs: Infinity }];
    const put = (row: Partial<ScoreRow> & Pick<ScoreRow, "status" | "why">, m?: { what: string; startMs: number; endMs: number }, span = over[0]!) => {
      const id = m ? shot?.id ?? shotAt((m.startMs + m.endMs) / 2) : span.id;
      if (wanted(id)) rows.push({ ...base, shot: id, what: m?.what ?? "", listedMs: m ? [m.startMs, m.endMs] : [span.startMs, Math.min(span.endMs, last)], ...row });
    };
    if (part.kind === "footage") { for (const s of over) put({ status: "excluded", why: "live footage is a slot to refill, not motion to recreate" }, undefined, s); continue; }
    if (part.method === "box") {
      const key = partKey(part), known = input.boxes?.limits?.[key], limits = known && BoxLimitsSchema.parse(known), rawRef = refBoxes[key] ?? [], rawGot = gotBoxes?.[key] ?? [], ra = withinLimits(rawRef, limits), ga = withinLimits(rawGot, limits);
      const stop = !rawRef.length ? "no boxes were given for this part in the reference" : !ra.length ? "the reference boxes are not known at any time" : pathOf(ra, ref.frameMs).every > TOLERANCE_MS ? "the reference boxes are further apart than the time tolerance" : ra.at(-1)!.t > ref.durationMs ? "the reference boxes run past the end of the reference" : !gotBoxes ? "its boxes were not taken from this render. Score the page itself, so that they are captured in the same run" : "";
      if (stop) { for (const s of over) put({ status: "unmeasured", why: stop }, undefined, s); continue; }
      for (const s of over) {
        const half = ref.frameMs / 2, mine = (v: BoxSample[]) => v.filter((x) => x.t >= s.startMs - half && x.t < s.endMs - half), all = mine(ra), here = all.filter((x) => !covered(x)); if (!all.length && !mine(ga).length) continue;
        if (!here.length && all.length) { put({ status: "excluded", why: "this part is made of pixels reused from the reference" }, undefined, s); continue; }
        if (!here.length) { put({ status: "miss", why: "position", position: { status: "miss", compared: 0, missing: 0, extra: mine(ga).length, missingAt: null, extraAt: mine(ga)[0]!.t, meanError: 0, worst: null, lateMs: null } }, undefined, s); continue; }
        // The clip's own start and end are no appearing or going. A cut inside it is, and may be as far off as anything else.
        const edge = { startMs: s.startMs <= ref.times[0]! ? s.startMs : -Infinity, endMs: s.endMs >= ref.times.at(-1)! ? ref.times.at(-1)! : Infinity }, position = scorePositions(here, mine(ga).filter((x) => !covered(x)), ref.frameMs, edge);
        put({ status: position.status, why: position.status === "miss" ? "position" : "", position }, undefined, s);
      }
      moves.forEach((m, i) => { const during = ra.filter((x) => x.t >= m.startMs && x.t <= m.endMs); if (during.length && during.every(covered)) return put({ status: "excluded", why: "this part is made of pixels reused from the reference" }, m);
        const s = scoreBoxMove(m.by ? rawRef : ra, m.by ? rawGot : ga, moves, i, inside, gotInside, { ref: within(ref.times, inside), got: within(got.times, gotInside) });
        if (s.status === "unmeasured") return put({ status: "unmeasured", why: known ? "the two videos do not both show this part whole at that time" : "the reference boxes do not move here, so the manifest is wrong for this move" }, m);
        const refMs: [number, number] = [s.ref.start, s.ref.end];
        // Only for boxes the measuring gave: a person who listed a move by hand vouched for its start.
        if (known && s.status === "miss" && "startOffMs" in s && inDoubt(ra, ga, moves, i, inside, gotInside)) return put({ status: "unmeasured", why: "it drifts slowly before or after this move, so its start or settle cannot be told to the limit", refMs, startOffMs: s.startOffMs, endOffMs: s.endOffMs }, m);
        put("startOffMs" in s ? { status: s.status, why: s.status === "miss" ? "timing" : "", refMs, startOffMs: s.startOffMs, endOffMs: s.endOffMs } : { status: "miss", why: "does not move", refMs }, m); });
      continue;
    }
    const ra = a.parts.get(part)!, ga = b.parts.get(part)!;
    if (!moves.length) { for (const s of over) put(stillRow(ra, ga, s), undefined, s); continue; }
    if (part.method === "cut") { scoreCuts(ra, ga, moves).forEach((c, i) => put(c, moves[i]!)); continue; }
    moves.forEach((m, i) => { const { status, reason, ...rest } = scoreMove(ra, ga, moves, i, inside, gotInside); put({ status, why: reason, ...rest }, m); });
  }

  // Tie each difference to the listed parts it lies on. A move that is right in time but in the wrong place is a miss.
  const byName = new Map(parts.map((p) => [p.part, p]));
  const areas: ScoreArea[] = check.areas.map((x) => {
    const names = new Set<string>();
    for (const [part, p] of byName) {
      if (part.kind === "footage") continue; const [x0, y0, x1, y1] = part.roi, w = Math.min(x1, x.box.x + x.box.w) - Math.max(x0, x.box.x), h = Math.min(y1, x.box.y + x.box.h) - Math.max(y0, x.box.y);
      if (w <= 0 || h <= 0 || w * h < 0.25 * Math.min(x.box.w * x.box.h, (x1 - x0) * (y1 - y0)) || (p.shot && (x.toMs < p.shot.startMs || x.fromMs >= p.shot.endMs))) continue;
      names.add(part.name);
      for (const r of rows) if (r.part === part.name && r.method !== "box" && r.status === "pass" && (part.shot === undefined || r.shot === part.shot) && (!measured || w * h > TOUCH * (x1 - x0) * (y1 - y0)) && x.fromMs <= r.listedMs[1] + TOLERANCE_MS && x.toMs >= r.listedMs[0] - TOLERANCE_MS) { r.status = "miss"; r.why = "place"; }
    }
    return { ...x, parts: [...names], shot: shotAt((x.fromMs + x.toMs) / 2) };
  });
  /** Whether one of these differences lies on a part, where that part is at the time. */
  const touches = (areas: readonly Area[], part: ScorePart, a: number, b: number) => { const key = partKey(part), boxes = part.method === "box" ? [...(refBoxes[key] ?? []), ...(gotBoxes?.[key] ?? [])] : null, [l, u, r, d] = part.roi; return areas.some((x) => x.fromMs <= b + TOLERANCE_MS && x.toMs >= a - TOLERANCE_MS && (boxes ?? [{ t: (a + b) / 2, x: l, y: u, w: r - l, h: d - u }]).some((s) => (!boxes || (s.t >= Math.max(a, x.fromMs) - TOLERANCE_MS && s.t <= Math.min(b, x.toMs) + TOLERANCE_MS)) && Math.max(0, Math.min(s.x + s.w, x.box.x + x.box.w) - Math.max(s.x, x.box.x)) * Math.max(0, Math.min(s.y + s.h, x.box.y + x.box.h) - Math.max(s.y, x.box.y)) > TOUCH * s.w * s.h)); };
  const inShot = (x: ScoreArea, s: Bounds) => x.fromMs < s.endMs && x.toMs >= s.startMs;
  if (measured) {
    /** Where the ink is says nothing about what the letters look like. So it only clears a row where the pictures already differ, and never a shot or the whole. */
    const differ = (id: string | null) => { const s = asked.find((x) => x.id === id); return s ? areas.some((x) => inShot(x, s)) : id === null && areas.length > 0; };
    const asks: { row: ScoreRow; touched: boolean; film: boolean; known: boolean; q: Question[] }[] = [];
    /** Read as the same shape in both, and in another place for most of the time: then the measuring is right about it. Not for writing, where a letter may have been taken for the one beside it. */
    const alike = (a: number, b: number) => Math.abs(a - b) <= Math.min(0.015, Math.max(0.004, 0.15 * b)), aside = (key: string) => { const a = refBoxes[key] ?? [], b = pathOf(gotBoxes?.[key] ?? [], got.frameMs); let n = 0, off = 0; for (const s of a) { const g = boxAt(b, s.t); if (!g || !alike(g.w, s.w) || !alike(g.h, s.h)) continue; n++; if (Math.max(Math.abs(g.x - s.x), Math.abs(g.y - s.y)) > TOLERANCE_POSITION) off++; } return a.length > 3 && off > 0.6 * a.length && n > 0.8 * a.length; };
    for (const { part, shot } of parts) {
      if (part.kind === "footage") continue; const key = partKey(part), boxes = part.method === "box" ? [...(refBoxes[key] ?? []), ...(gotBoxes?.[key] ?? [])] : null, mine = refBoxes[key] ?? [];
      for (const r of rows) {
        if (r.part !== part.name || r.method !== part.method || (r.shot !== null && part.shot !== undefined && r.shot !== part.shot) || r.why === "place" || (!r.what && r.status === "miss" && !isWriting(part.kind) && aside(key)) || (r.status !== "miss" && r.status !== "unmeasured")) continue;
        const [from, to] = r.listedMs, during = boxes ? mine.filter((s) => s.t >= from - 100 && s.t <= to + 100) : [], roi = !boxes ? part.roi : during.length ? ([Math.max(0, Math.min(...during.map((s) => s.x))), Math.max(0, Math.min(...during.map((s) => s.y))), Math.min(1, Math.max(...during.map((s) => s.x + s.w))), Math.min(1, Math.max(...during.map((s) => s.y + s.h)))] as const) : null;
        const inside = shot && { startMs: ownCut(a.whole, b.whole, shot.startMs) - 0.01, endMs: (Number.isFinite(shot.endMs) ? ownCut(a.whole, b.whole, shot.endMs) : Infinity) - 0.01 }, axes = r.what ? travels(during) : (["x", "y"] as const), /* Where the ink is does not tell when it fades. */ ink = boxes && axes.length && (isWriting(part.kind) || lettering?.has(key)) ? axes : undefined, at = (startMs: number, endMs: number, place?: Question["place"]): Question => ({ roi: [...roi!] as Question["roi"], startMs, endMs, ...(inside ? { inside } : {}), ...(place ? { place } : {}) }), long = to - from;
        asks.push({ row: r, touched: touches(check.areas, part, from, to), film: touches(check.film, part, from, to), known: lettering?.get(key) !== false, q: !roi ? [] : r.what ? [{ ...at(from - 100, to + 100), ...(ink ? { ink } : {}) }, at(from - 100, from + long * 0.4), at(from + long * 0.6, to + 100)] : [{ ...at(during[0]?.t ?? from, during.at(-1)?.t ?? to, isWriting(part.kind) ? "ink" : "edges"), ...(ink ? { ink } : {}) }] });
      }
    }
    const answers = await readGuided(asks.flatMap((x) => x.q), ref, got, opts); let at = 0; const read = asks.map((x) => ({ ...x, own: answers.slice(at, (at += x.q.length)) }));
    // Moves first: they tell the time of a part that then rests for so long that its whole path hardly can.
    for (const { row: r, touched, film, known, own } of [...read.filter((x) => x.row.what), ...read.filter((x) => !x.row.what)]) {
      const [all, first, last] = own, moved = r.what ? [] : rows.filter((x) => x.what && x.part === r.part && x.method === r.method && x.shot === r.shot); r.read = "picture";
      const wrong = own.some((x) => x.time === "wrong"), off = own.some((x) => x.time === "off"), sure = (x: Answer) => x.time === "right" || !!x.same;
      // A likeness that is only a rough one has to hold at the start and at the settle too, and where nothing else differs.
      const right = !!all && !wrong && ((all.ink === "right" && (known || !touched) && differ(r.shot)) || !off && (r.what ? all.time === "right" || (!touched && own.every(sure)) : !touched && all.stands && (sure(all) || all.time === "still" || (!!all.about && moved.length > 0 && moved.every((x) => x.status === "pass")))));
      if (right) { Object.assign(r, { status: "pass", why: "" }); delete r.startOffMs; delete r.endOffMs; if (r.position) delete r.position; continue; }
      if (r.what && wrong) { const by = (x?: typeof all) => (x && (x.time === "right" || x.time === "wrong") ? x.lateMs : undefined), whole = by(all) ?? by(first) ?? by(last)!; Object.assign(r, { status: "miss", why: "timing", refMs: r.refMs ?? r.listedMs, startOffMs: by(first) ?? whole, endOffMs: by(last) ?? whole }); continue; }
      // Letters of another shape differ at every time and place, so for lettering that alone is no sign of a wrong one. On film it is the only sign there is. What the spec has no part for may be a thing of its own that lies on the letters and is missing.
      if (r.status === "miss" && !wrong && (all?.ink && (known || !touched) ? all.ink !== "off" && !(off && film) : !touched && !off)) { r.status = "unmeasured"; r.why = `${measured[`${r.shot === null ? "" : `${r.shot}/`}${r.part}`] ?? "the two videos were not cut into the same pieces here"}, and ${unsure(r, own)}`; }
    }
  }
  const ofPart = ({ part }: (typeof parts)[number]) => rows.filter((r) => r.part === part.name && r.method === part.method && (part.shot === undefined || r.shot === part.shot));
  // The picture has been compared from further away than a letter is wide. So each small part is looked at close by, at three moments.
  const close = parts.flatMap((p) => (p.part.method !== "box" || p.part.kind === "footage" ? [] : ofPart(p).filter((row) => !row.what && row.status === "pass").flatMap((row) => { const key = partKey(p.part), limits = input.boxes?.limits?.[key], v = withinLimits(refBoxes[key] ?? [], limits).filter((x) => x.t >= row.listedMs[0] && x.t <= row.listedMs[1] && (x.opacity ?? 1) >= 0.5), path = pathOf(withinLimits(gotBoxes?.[key] ?? [], limits), got.frameMs); return v.length ? [0.25, 0.5, 0.75].map((k) => ({ row, ask: { box: v[Math.floor(k * v.length)]!, got: path } })) : []; })));
  if (shapeOk) (await lookAt(close.map((x) => x.ask), ref, got, opts)).forEach((v, i) => { if (v !== null && v < SAME_LOOK) Object.assign(close[i]!.row, { status: "unmeasured", why: UNLIKE }); });
  // On film a difference is no fault, as other film may be meant to be there. What lies on it cannot be told from it, so that is left to the eye.
  const loose = check.film.filter((x) => { let on = false; for (const p of parts) if (p.part.kind !== "footage") for (const row of ofPart(p)) if (row.status !== "excluded" && touches([x], p.part, row.listedMs[0], row.listedMs[1])) { on = true; if (row.status !== "miss" || (row.why === "looks" && !touches(check.areas, p.part, row.listedMs[0], row.listedMs[1]))) Object.assign(row, { status: "unmeasured", why: ON_FILM }); } return !on; });
  // Film that moves speaks for a place only while it is there, so it is asked at every frame of the gap.
  const hides = (m: Mask, g: ScoreGap) => {
    const a = g.startMs ?? 0, b = g.endMs ?? ref.durationMs; if (!gapIn(g, m) || !inMask(m, g.box, a, b)) return false; if (!m.at) return true;
    const on = ref.times.filter((t) => t >= Math.max(a, m.startMs) && t < Math.min(b, m.endMs)); return (on.length ? on : [a]).every((t) => { const f = m.at!(t); return !!f && inMask({ ...m, roi: [f.x, f.y, f.x + f.w, f.y + f.h] }, g.box, a, b); });
  };
  const gaps: ScoreResult["gaps"] = (input.gaps ?? []).filter((g) => spans.some((s) => gapIn(g, s))).map((g) => ({ ...g, status: g.startMs === undefined && g.endMs === undefined && !g.box ? "note" : masks.some((m) => hides(m, g)) ? "excluded" : "open" }));
  // What lies on no part, such as a title that only the render has, is told once for each shot, and once for all that is in no shot.
  const during = (x: Area, s: Bounds) => gapIn({ startMs: x.fromMs, endMs: x.toMs }, s);
  for (const own of [...asked.map((s) => loose.filter((x) => during(x, s))), input.shots ? [] : loose.filter((x) => !shots.some((s) => during(x, s)))]) { if (own.length) gaps.push({ what: "something on film", reason: ON_FILM, startMs: Math.min(...own.map((x) => x.fromMs)), endMs: Math.max(...own.map((x) => x.toMs)), box: hull(own.map((x) => x.box)), status: "open" }); }

  const counts = count(rows), open = gaps.filter((g) => g.status === "open"), instructions: string[] = [];
  const judge = (c: Record<RowStatus, number>, faults: number, unread: number): ScoreVerdict => (c.miss || faults ? "miss" : c.unmeasured || unread || !c.pass ? "not_fully_measured" : "pass");
  const perShot = asked.map((s) => { const own = rows.filter((r) => r.shot === s.id), c = count(own), faults = areas.filter((x) => inShot(x, s)).length + (shapeOk ? 0 : 1) + (lengthOk || s.endMs <= got.durationMs + TOLERANCE_MS ? 0 : 1), v = judge(c, faults, open.filter((g) => gapIn(g, s)).length + (check.cut || (shapeOk && !check.frames) ? 1 : 0)); return { id: s.id, verdict: v, pass: v === "pass", counts: c, areas: faults }; });
  const own = judge(counts, areas.length + (lengthOk ? 0 : 1) + (shapeOk ? 0 : 1), open.length + (shapeOk && !check.frames ? 1 : 0)), verdict: ScoreVerdict = own === "pass" && perShot.some((s) => !s.pass) ? "not_fully_measured" : own;

  if (!shapeOk) instructions.push(`The render has another shape: ${gates.shape.render}, and the reference is ${gates.shape.reference}. Use the reference's shape; places cannot be compared until then.`);
  if (!lengthOk) { const off = got.durationMs - Math.min(end, ref.durationMs); instructions.push(`The render ends ${Math.abs(Math.round(off))} ms ${off > 0 ? "late" : "early"}: it is ${gates.duration.renderMs} ms long and should be ${Math.round(Math.min(end, ref.durationMs))} ms.`); }
  for (const r of rows) if (r.status === "miss" || r.status === "unmeasured") { const line = instructionFor(r); if (line) instructions.push(line); }
  // Timing already told by a row is not told twice.
  const told = areas.filter((x) => !(x.lateMs !== undefined && rows.some((r) => r.why === "timing" && x.parts.includes(r.part)))); for (const x of told.slice(0, TOLD)) instructions.push(areaLine(x));
  if (told.length > TOLD) instructions.push(`${told.length - TOLD} smaller differences are listed under areas.`);
  for (const g of open) instructions.push(`${g.reason === ON_FILM ? "Not measured" : "Not measured in the reference"}: ${g.what}${g.startMs === undefined ? "" : ` from ${Math.round(g.startMs)} to ${Math.round(g.endMs ?? g.startMs)} ms`}${g.box ? `, ${where(g.box)}` : ""}. ${g.reason}.`);
  for (const s of perShot) if (!s.counts.pass && !s.counts.miss && !s.counts.unmeasured) instructions.push(`Shot ${s.id}: nothing ${s.counts.excluded ? "outside footage and reused pixels" : "in it"} was scored, so nothing shows that it matches. List its parts; one with no moves is checked for staying still.`);
  if (!shots.length && !counts.pass && !counts.miss && !counts.unmeasured) instructions.push(`Nothing ${counts.excluded ? "outside footage and reused pixels " : ""}was scored, so nothing shows that the render matches. List its parts.`);

  // Rounded only now: every limit above was held against the exact values.
  for (const r of rows) {
    if (r.refMs) r.refMs = [Math.round(r.refMs[0]), Math.round(r.refMs[1])];
    if (r.likeness) r.likeness = r.likeness.map(r2) as [number, number, number];
    if (r.changeRatio !== undefined) r.changeRatio = r2(r.changeRatio);
    if (r.startOffMs !== undefined) r.startOffMs = Math.round(r.startOffMs);
    if (r.endOffMs !== undefined) r.endOffMs = Math.round(r.endOffMs);
  }
  return {
    version: 2, tolerance: { ms: TOLERANCE_MS, position: TOLERANCE_POSITION }, verdict, pass: verdict === "pass", counts, gates, rows, areas,
    frame: { checked: shapeOk && check.frames > 0, frames: check.frames, excluded: +check.excluded.toFixed(4), cut: check.cut }, gaps, shots: perShot, instructions,
    diagnostics: { ssim: stillsAt.map((t) => { const p = a.stills.get(t), q = b.stills.get(t); return { t, value: p && q && a.width === b.width && a.height === b.height ? +ssim(p, q, a.width, a.height).toFixed(3) : null }; }) },
  };
}
