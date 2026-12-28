import { cardBox, cardsShown, outlineOf, readCards, type CardRow, type Outline } from "./cards";
import { DecodeError, oneDeadline, openVideo, sizeFor, streamFrames, type DecodeOptions, type VideoSource } from "./decode";
import { extractBlobs, groupUnits, type Blob, type PxBox, type Unit } from "./extract";
import { LEANS, lineFrame, splitLine, type LetterLine, type LineFrame } from "./letters";
import { movesOf, movesOfNumber, sampleOf, type MoveContext, type Series } from "./moves";
import { TitleFinder, titleShown, type Title } from "./overlay";
import { borderColor, scanShots, type ShotScan } from "./shots";
import { filmed, surveyShots, type Survey } from "./survey";
import { panOf, unexplained, type Explainer } from "./unexplained";
import { inside, spelling, track, unlike, type Item, type Track } from "./track";
import { MEASUREMENT_VERSION, MeasurementSchema, type MeasuredPart, type MeasuredShot, type Measurement, type Unmeasured } from "./types";

export * from "./decode";
export * from "./types";

export const MEASURE_LIMITS = { width: 960, /** Marks kept per shot before the smallest are let go. */ marksPerShot: 400_000, partsPerShot: 120 } as const;
/** This many like marks at once are given as one field. */
const FIELD = 25;
export interface MeasureOptions extends DecodeOptions { onProgress?: (done: number, of: number) => void }

type Rgb = [number, number, number];
interface FrameData { ground: Rgb; blobs: Blob[]; units: Unit[] }
interface Draft extends Omit<MeasuredPart, "id" | "parent" | "stack" | "moves" | "boxes" | "visible"> { series: Series; order: number; over: number | null; appears: boolean; disappears: boolean; parentOf: Draft | null; look: Item; lastLook: Item; field?: boolean; colors?: Rgb[] }
const med = (a: readonly number[]) => [...a].sort((x, y) => x - y)[a.length >> 1] ?? 0, r4 = (n: number) => Math.round(n * 1e4) / 1e4, r1 = (n: number) => Math.round(n * 10) / 10;

/** Footage has detail everywhere and no single colour along its edge. Limits sit in the gap between the two kinds. */
function kindOf(border: number, flat: number): { kind: "graphics" | "footage" | "unclear"; confidence: number } {
  const g = (border - 0.61) / 0.35 + (flat - 0.7) / 0.25; if (border < 0.61 && flat < 0.7) return { kind: "footage", confidence: Math.min(1, 0.5 - g / 2) };
  return border >= 0.61 || flat >= 0.8 ? { kind: "graphics", confidence: Math.max(0.3, Math.min(1, 0.5 + g / 2)) } : { kind: "unclear", confidence: 0.3 };
}

/** Many small marks of one look, such as a grid of dots, are one thing to a reader. Returns each such field and the tracks it takes in. */
function fieldsOf(tracks: readonly Track[], size: number): { field: Track; members: Set<Track>; most: number }[] {
  const small = tracks.filter((t) => med(t.items.map((i) => (i.x1 - i.x0) * (i.y1 - i.y0))) < size * 0.0015 && t.items.filter((i) => i.kind === "text").length <= t.items.length / 2), left = new Set(small), out: { field: Track; members: Set<Track>; most: number }[] = [];
  for (const seed of small) {
    if (!left.has(seed)) continue; const c = seed.items[seed.items.length >> 1]!.color, members = new Set([...left].filter((t) => Math.max(...t.items[t.items.length >> 1]!.color.map((x, k) => Math.abs(x - c[k]!))) < 50)), per = new Map<number, Item[]>(); left.delete(seed);
    for (const t of members) t.frames.forEach((f, i) => per.set(f, [...(per.get(f) ?? []), t.items[i]!])); const most = Math.max(...[...per.values()].map((v) => v.length)); if (most < FIELD) continue;
    const frames = [...per].filter(([, v]) => v.length >= FIELD / 2).map(([f]) => f).sort((a, b) => a - b), items = frames.map((f): Item => { const v = per.get(f)!; return { x0: Math.min(...v.map((i) => i.x0)), y0: Math.min(...v.map((i) => i.y0)), x1: Math.max(...v.map((i) => i.x1)), y1: Math.max(...v.map((i) => i.y1)), color: seed.items[0]!.color, strength: med(v.map((i) => i.strength)), area: v.reduce((n, i) => n + i.area, 0), kind: "shape", marks: v.length, parent: -1 }; });
    for (const t of members) left.delete(t); out.push({ field: { frames, items, at: frames.map(() => 0), startsBy: "appears", endsBy: "disappears" }, members, most });
  }
  return out;
}

const seriesOf = (t: Track): Series => { const top = [...t.items.map((i) => i.strength)].sort((a, b) => a - b), full = Math.max(1, top[Math.floor((top.length - 1) * 0.9)]!); return { frames: t.frames, x0: t.items.map((i) => i.x0), x1: t.items.map((i) => i.x1), y0: t.items.map((i) => i.y0), y1: t.items.map((i) => i.y1), opacity: t.items.map((i) => Math.min(1, i.strength / full)) }; };
/** Steady colours a part goes through at full strength. A fade changes its strength instead, and thin marks are too blurred to say. */
function recolorsOf(d: Draft, t: (f: number) => number): NonNullable<MeasuredPart["recolors"]> {
  const s = d.series, c = d.colors; if (!c || d.field || d.kind === "picture") return []; const far = (a: Rgb, b: Rgb) => Math.max(...a.map((x, k) => Math.abs(x - b[k]!))), at = s.frames.flatMap((_, k) => (s.opacity[k]! >= 0.85 && Math.min(s.x1[k]! - s.x0[k]!, s.y1[k]! - s.y0[k]!) >= 10 ? [k] : []));
  const levels: { from: number; to: number; color: Rgb }[] = []; for (let i = 0; i + 2 < at.length;) { let j = i; while (j + 1 < at.length && far(c[at[j + 1]!]!, c[at[i]!]!) <= 8) j++; if (j - i < 2) { i++; continue; } const color = c[at[(i + j) >> 1]!]!, last = levels.at(-1); if (last && far(last.color, color) <= 30) last.to = at[j]!; else levels.push({ from: at[i]!, to: at[j]!, color }); i = j + 1; }
  return levels.slice(1, 13).map((l, i) => ({ startMs: t(s.frames[levels[i]!.to]!), endMs: t(s.frames[l.from]!), from: [...levels[i]!.color] as Rgb, to: [...l.color] as Rgb }));
}
const itemOf = (u: Unit, blobs: readonly Blob[]): Item => ({ x0: u.x0, y0: u.y0, x1: u.x1, y1: u.y1, color: u.color, strength: u.strength, area: u.area, kind: u.kind, marks: u.blobs.length, parent: u.parent, ...(u.field ? { field: true } : u.blobs.length === 1 ? { shape: blobs[u.blobs[0]!]!.shape, soft: blobs[u.blobs[0]!]!.soft } : { letters: u.blobs.map((i) => blobs[i]!.shape) }) });

const around = (tracks: readonly Track[], w: number, h: number) => { let x0 = w, y0 = h, x1 = 0, y1 = 0; for (const t of tracks) for (const i of t.items) { x0 = Math.min(x0, i.x0); y0 = Math.min(y0, i.y0); x1 = Math.max(x1, i.x1); y1 = Math.max(y1, i.y1); } return { x: r4(x0 / w), y: r4(y0 / h), w: r4((x1 - x0) / w), h: r4((y1 - y0) / h) }; };

/** Rows that hold marks on the ground in some frame, parted by rows that never do. */
function bandsOf(frames: readonly FrameData[], h: number): [number, number][] { const on = new Uint8Array(h); for (const f of frames) for (const b of f.blobs) if (b.parent < 0) on.fill(1, b.y0, b.y1); const out: [number, number][] = []; let a = -1; for (let y = 0; y <= h; y++) { if (y < h && on[y] && a < 0) a = y; if ((y === h || !on[y]) && a >= 0) { out.push([a, y]); a = -1; } } return out; }
interface LineJob { band: [number, number]; ink: LineFrame[] }
interface CardJob { rows: [number, number]; outlines: Outline[] }
interface ShotWork { frames: FrameData[]; dropped: number; titles: Title[]; finder: TitleFinder | null; shown: number[][]; lines: LineJob[]; skipped: number; cards: CardJob | null; kept: number }

/** Lines worth reading letter by letter: a steady band on the ground with several upright marks whose spacing or number changes. */
const LINES = 12, INK_BYTES = 400_000_000;
/** How many lines of a shot are read: fewer in a very long one, as each keeps its ink for every frame. */
export const linesRead = (frames: number, w: number): number => Math.min(LINES, Math.floor(INK_BYTES / (frames * w * LEANS.length * 2)));
function lineJobs(frames: readonly FrameData[], w: number, h: number): LineJob[] {
  return bandsOf(frames, h).filter(([y0, y1]) => {
    const H = y1 - y0; if (H < Math.max(14, h * 0.05) || H > h * 0.5) return false;
    const rows = frames.map((f) => f.blobs.filter((b) => b.parent < 0 && b.y0 >= y0 && b.y1 <= y1 && b.y1 - b.y0 > H * 0.4)), counts = rows.map((r) => r.length), most = Math.max(...counts); if (most < 4 || most > 40 || counts.some((n) => n === 0)) return false;
    // One line of type: heights alike, one colour, and wide enough to be the line itself.
    const tall = rows.flat().map((b) => b.y1 - b.y0); if (med(tall) < H * 0.45) return false;
    const c0 = rows[0]![0]!.color; if (rows.flat().filter((b) => Math.max(...b.color.map((c, k) => Math.abs(c - c0[k]!))) > 60).length > rows.flat().length * 0.1) return false;
    const gaps = rows.filter((r) => r.length === most).map((r) => { const s = [...r].sort((a, b) => a.x0 - b.x0), L = s[0]!.x0, W = s.at(-1)!.x1 - L; return s.map((b) => (b.x0 - L) / W); }), moved = gaps.length > 1 && Math.max(...gaps[0]!.map((_, i) => Math.max(...gaps.map((g) => g[i]!)) - Math.min(...gaps.map((g) => g[i]!)))) > 0.03;
    return moved || counts.filter((n) => n < most).length > frames.length * 0.15;
  }).map(([y0, y1]) => ({ band: [Math.max(0, y0 - 1), Math.min(h, y1 + 1)], ink: [] }));
}
function cardJob(frames: readonly FrameData[], w: number, h: number): CardJob | null {
  const big = frames.map((f) => f.blobs.filter((b) => b.parent < 0 && b.y1 - b.y0 >= h * 0.22 && b.x1 - b.x0 >= w * 0.05)), on = big.filter((b) => b.length); if (on.length < frames.length * 0.8) return null;
  const y0 = Math.min(...on.flat().map((b) => b.y0)), y1 = Math.max(...on.flat().map((b) => b.y1)), wide = on.map((b) => Math.max(...b.map((x) => x.x1)) - Math.min(...b.map((x) => x.x0)));
  // The band the cards fill may not reach the frame's edge, and must be much wider than a card.
  return y0 > 1 && y1 < h - 1 && med(wide) > (y1 - y0) * 1.1 ? { rows: [Math.max(0, y0 - 1), Math.min(h, y1 + 1)], outlines: [] } : null;
}

function tracksToDrafts(work: ShotWork, first: number, w: number, h: number, frameMs: number, skip: (b: PxBox, parent: number) => boolean, unmeasured: Unmeasured[], times: readonly number[]): Draft[] {
  const items = work.frames.map((f) => f.units.map((u) => itemOf(u, f.blobs))), tracks = track(items, first, Math.max(2, Math.round(80 / Math.max(1, frameMs)))), owner = new Map<string, Track>(); for (const t of tracks) t.frames.forEach((f, i) => owner.set(`${f}:${t.at[i]}`, t));
  const size = w * h, drafts = new Map<Track, Draft>(); let specks = 0, brief = 0, soft = 0;
  // A photo's own details are not parts.
  const flatness = (t: Track) => med(t.frames.map((f, i) => work.frames[f - first]!.units[t.at[i]!]!.flat)), picture = new Set(tracks.filter((t) => t.items[0]!.kind !== "text" && flatness(t) < 0.45 && med(t.items.map((i) => (i.x1 - i.x0) * (i.y1 - i.y0))) > size * 0.015));
  const parentTrack = (t: Track) => { const votes = new Map<Track, number>(); t.frames.forEach((f, i) => { const p = t.items[i]!.parent; const o = p >= 0 ? owner.get(`${f}:${p}`) : undefined; if (o) votes.set(o, (votes.get(o) ?? 0) + 1); }); const top = [...votes].sort((a, b) => b[1] - a[1])[0]; return top && top[1] >= t.frames.length * 0.5 ? top[0] : null; };
  const best = (t: Track) => t.items.reduce((a, b, i) => (b.strength > t.items[a]!.strength ? i : a), 0), ground = (f: number) => work.frames[f - first]!.ground, near = (a: readonly number[], b: readonly number[]) => Math.max(...a.map((c, k) => Math.abs(c - b[k]!))) < 20, holes: Track[] = [];
  let picked = tracks.filter((t) => {
    const area = Math.max(...t.items.map((i) => (i.x1 - i.x0) * (i.y1 - i.y0))), up = parentTrack(t);
    for (let p = up, n = 0; p && n < 4; p = parentTrack(p), n++) if (picture.has(p)) return false;
    if (skip(t.items[t.items.length >> 1]!, t.items[t.items.length >> 1]!.parent)) return false;
    // The ground seen through a letter or a ring is a hole, not a part. Lines of marks on a card are type in the ground's colour.
    if (up && t.items[0]!.kind !== "text" && near(t.items[best(t)]!.color, ground(t.frames[best(t)]!))) { holes.push(t); return false; }
    if (t.items.filter((i) => i.soft).length >= t.items.length * 0.6) { soft++; return false; }
    if (area < size * 0.0002) { specks++; return false; } if (t.frames.length < 2 && area < size * 0.004) { brief++; return false; }
    return true;
  }).sort((a, b) => Math.max(...b.items.map((i) => i.area)) * Math.sqrt(b.frames.length) - Math.max(...a.items.map((i) => i.area)) * Math.sqrt(a.frames.length));
  const last = first + work.frames.length - 1, fields = new Map<Track, number>(), fieldNote = (t: Track, most: number) => { fields.set(t, most); unmeasured.push({ what: `the paths of up to ${most} small like marks`, reason: "they are given as one field with one box; following each one is not reliable", startMs: r1(times[t.frames[0]!]!), endMs: r1(times[t.frames.at(-1)!]!), box: around([t], w, h) }); };
  for (const t of picked) if (t.items.filter((i) => i.field).length > t.items.length / 2) fieldNote(t, Math.max(...t.items.map((i) => i.marks)));
  for (const { field, members, most } of fieldsOf(picked, size)) { if (field.frames[0] === first) field.startsBy = "start"; if (field.frames.at(-1) === last) field.endsBy = "end"; picked = [field, ...picked.filter((t) => !members.has(t))]; fieldNote(field, most); }
  if (specks) unmeasured.push({ what: `${specks} very small marks`, reason: "under 0.02% of the frame, too small to follow" }); if (soft) unmeasured.push({ what: `${soft} faint patches with no edge of their own`, reason: "they look like shadows or glows, which are not parts" }); if (brief) unmeasured.push({ what: `${brief} marks seen in one frame only`, reason: "too brief to tell from noise" });
  if (picked.length > MEASURE_LIMITS.partsPerShot) {
    const lost = picked.slice(MEASURE_LIMITS.partsPerShot), share = lost.map((t) => (100 * Math.max(...t.items.map((i) => (i.x1 - i.x0) * (i.y1 - i.y0)))) / size), pc = (n: number) => `${n.toFixed(n < 0.1 ? 2 : 1)}%`, span = (v: number[], say: (n: number) => string) => { const lo = say(Math.min(...v)), hi = say(Math.max(...v)); return lo === hi ? lo : `${lo} to ${hi}`; };
    unmeasured.push({ what: `${lost.length} smaller or briefer parts, each ${span(share, pc)} of the frame and seen for ${span(lost.map((t) => t.frames.length), String)} frames`, reason: `only the ${MEASURE_LIMITS.partsPerShot} largest parts of a shot are listed`, startMs: r1(times[Math.min(...lost.map((t) => t.frames[0]!))]!), endMs: r1(times[Math.max(...lost.map((t) => t.frames.at(-1)!))]!), box: around(lost, w, h) });
  }
  // Letters inside a word, followed on their own, to see whether they arrive one after another.
  const marks = track(work.frames.map((f) => f.blobs.map((b): Item => ({ ...b, kind: "mark", marks: 1 }))), first, 1, 1.6);
  for (const t of picked.slice(0, MEASURE_LIMITS.partsPerShot)) {
    const item = t.items[0]!, kinds = t.items.filter((i) => i.kind === "text").length, kind: Draft["kind"] = picture.has(t) ? "picture" : kinds > t.items.length / 2 ? "text" : t.items.filter((i) => i.kind === "surface").length >= t.items.length / 2 && item.kind !== "text" && !holes.some((o) => parentTrack(o) === t) ? "surface" : "shape", notes: string[] = [];
    if (t.endsBy === "merges") notes.push("it ran into a neighbour of the same look and could not be told apart from then on"); if (fields.has(t)) notes.push(`a field of up to ${fields.get(t)} small like marks`); { const gone = t.frames.flatMap((f, i) => (i && f - t.frames[i - 1]! > 1 ? [t.frames[i - 1]! + 1] : [])); if (gone.length) notes.push(`not found for a frame or two at ${gone.slice(0, 5).map((f) => `${r1(times[f]!)} ms`).join(", ")}${gone.length > 5 ? " and later" : ""}; it is taken to be the same part after that`); } if (t.frames.length < 4) notes.push(`seen in ${t.frames.length} frames only`);
    const d: Draft = { kind, strategy: "regions", color: [...t.items[best(t)]!.color] as Rgb, startsBy: t.startsBy === "start" ? "shot" : t.startsBy, endsBy: t.endsBy === "end" ? "shot" : t.endsBy, series: seriesOf(t), colors: t.items.map((i) => i.color as Rgb), order: 0, over: null, appears: t.startsBy === "appears", disappears: t.endsBy === "disappears", parentOf: null, look: item, lastLook: t.items.at(-1)!, ...(fields.has(t) ? { field: true } : {}), ...(kind === "text" || fields.has(t) ? { marks: Math.max(...t.items.map((i) => i.marks)) } : {}), ...(notes.length ? { notes } : {}) };
    if (kind === "text" && t.startsBy !== "start") {
      const at = t.items.findIndex((i) => i.marks >= d.marks! * 0.9), f = t.frames[Math.max(0, at)]!, unit = work.frames[f - first]!.units[t.at[Math.max(0, at)]!]!, own = unit.blobs.map((b) => marks.find((m) => { const k = m.frames.indexOf(f); return k >= 0 && m.at[k] === b; })).filter((m): m is Track => !!m && m.frames.length >= 2), births = own.map((m) => m.frames[0]!);
      if (own.length >= 3 && Math.max(...births) - Math.min(...births) >= 2) { if (own.length > 60) (d.notes ??= []).push(`only the first 60 of its ${own.length} letters are listed`); d.letters = own.slice(0, 60).map((m, index) => { const s = seriesOf(m), end = Math.min(m.frames.length - 1, Math.max(0, m.frames.findIndex((_, i) => (["x0", "x1", "y0", "y1"] as const).every((k) => Math.abs(s[k][i]! - s[k][Math.min(s[k].length - 1, i + 4)]!) <= 1) && s.opacity[i]! > 0.85))), c = { times, w, h }; return { index: index + 1, firstMs: r1(times[m.frames[0]!]!), settleMs: r1(times[m.frames[end]!]!), from: sampleOf(s, 0, c), to: sampleOf(s, end, c) }; }); }
    }
    drafts.set(t, d);
  }
  for (const [t, d] of drafts) { const up = parentTrack(t); const over = up ? drafts.get(up) ?? null : null; let loop = false; for (let o = over; o && !loop; o = o.parentOf) loop = o === d;
    // Two parts can each lie on the other at different times, as when they trade colours. Only the first of the two claims stands.
    d.parentOf = loop ? null : over; }
  return [...drafts.values()];
}

/** What a finished shot leaves behind for the links to the next one. */
interface End { id: string; kind: string; look: Item }

/** Reads the motion in a video, shot by shot. No pass holds more than a frame or two of it, and only one shot's marks are kept at a time. */
export async function measureVideo(input: string | VideoSource, options: MeasureOptions = {}): Promise<Measurement> {
  const opts = oneDeadline(options), v = typeof input === "string" ? await openVideo(input, opts) : input, scan = await scanShots(v, opts), survey = await surveyShots(v, scan.shots, opts), { w, h } = sizeFor(v, Math.min(MEASURE_LIMITS.width, v.width)), N = v.times.length;
  const done: MeasuredShot[] = [], ends: { first: End[]; last: End[] }[] = [], start = (i: number): ShotWork & { kind: ReturnType<typeof kindOf> } => { const s = scan.shots[i]!, kind = kindOf(med(scan.ground.slice(s.cleanFirst, s.cleanLast + 1).map((g) => g.share)), survey.shots[i]!.flat); return { kind, frames: [], dropped: 0, titles: [], finder: kind.kind === "graphics" ? null : new TitleFinder(w, h), shown: [], lines: [], skipped: 0, cards: null, kept: 0 }; };
  // A second reader follows one shot behind the first, and only starts when a shot needs a second look.
  let again: ReturnType<typeof streamFrames> | null = null;
  const second = async (i: number, g: ShotWork) => {
    const s = scan.shots[i]!; again ??= streamFrames(v, { width: w, height: h, pix: "rgb24" }, opts);
    for (;;) {
      const next = await again.next(); if (next.done) throw new DecodeError("the clip ended early on the second look", "failed"); const f = next.value; if (f.index < s.first) continue;
      const ground = g.frames[f.index - s.first]?.ground;
      if (ground) { for (const l of g.lines) l.ink.push(lineFrame(f.data, w, l.band[0], l.band[1], ground)); if (g.cards) g.cards.outlines.push(outlineOf(f.data, w, g.cards.rows[0], g.cards.rows[1], ground, h * 0.1)); }
      if (g.titles.length) g.shown.push(g.titles.map((t) => titleShown(t, f.data)));
      if (f.index === s.last) return;
    }
  };
  try {
    let k = 0, g = start(0);
    for await (const f of streamFrames(v, { width: w, height: h, pix: "rgb24" }, opts)) {
      const s = scan.shots[k]!;
      if (g.finder) { if (f.index >= s.cleanFirst && f.index <= s.cleanLast) g.finder.read(f.index, f.data); if (f.index === s.last) { g.titles = g.finder.done(Math.min(f.index, s.cleanLast), s.cleanLast - s.cleanFirst + 1); g.finder = null; } }
      else {
        const ground = borderColor(f.data, w, h).color, e = extractBlobs({ px: f.data, w, h }, ground); g.dropped += e.dropped; let blobs = e.blobs;
        // Bounded however busy the picture is: past the limit only a frame's larger marks are kept, parents first as they are listed first.
        const room = Math.max(8, Math.floor((MEASURE_LIMITS.marksPerShot - g.kept) / Math.max(1, s.last - f.index + 1))); if (blobs.length > room) { g.dropped += blobs.length - room; blobs = blobs.slice(0, room); } g.kept += blobs.length;
        g.frames.push({ ground, blobs, units: groupUnits(blobs, w, ground).units });
        if (f.index === s.last) { const lines = lineJobs(g.frames, w, h); g.lines = lines.slice(0, linesRead(g.frames.length, w)); g.skipped = lines.length - g.lines.length; g.cards = cardJob(g.frames, w, h); }
      }
      if (f.index === s.last) {
        if (g.lines.length || g.cards || g.titles.length) await second(k, g);
        const r = finishShot(v, scan, survey, k, g.kind, g, w, h); done.push(r.shot); ends.push({ first: r.first, last: r.last });
        await new Promise((ok) => setImmediate(ok)); if (opts.signal?.aborted) throw new DecodeError("measuring cancelled", "cancelled");
        if (++k < scan.shots.length) g = start(k);
      }
      opts.onProgress?.(f.index + 1, N);
    }
  } finally { await (again as ReturnType<typeof streamFrames> | null)?.return(undefined); }
  const links = ends.slice(1).flatMap((b, i) => {
    const pairs = ends[i]!.last.flatMap((p) => b.first.map((q) => { const A = p.look, B = q.look, over = Math.min(inside(A, B), inside(B, A));
      // A cut often swaps the colours of type. The same number of marks in the same place is still the same word, with less certainty.
      const word = p.kind === "text" && q.kind === "text" && Math.min(A.marks, B.marks) >= 3 && Math.abs(A.marks - B.marks) <= 1 && (!A.letters || !B.letters || spelling(A.letters, B.letters) < 0.2); return { p, q, c: over * Math.max(word ? 0.8 : 0, 1 - unlike(A, B) / 0.8) }; })).filter((x) => x.c >= 0.5).sort((x, y) => y.c - x.c), used = new Set<End>();
    return pairs.flatMap(({ p, q, c }) => { if (used.has(p) || used.has(q)) return []; used.add(p); used.add(q); return [{ from: p.id, to: q.id, confidence: Math.round(c * 100) / 100 }]; });
  });
  const t = (f: number) => r1(v.times[f] ?? v.durationMs), id = (i: number) => `s${i + 1}`;
  return MeasurementSchema.parse({
    version: MEASUREMENT_VERSION, source: { width: v.width, height: v.height, frames: N, frameMs: v.frameMs, durationMs: r1(v.durationMs), startOffsetMs: v.startOffsetMs, matrix: v.matrix, matrixTagged: v.matrixTagged }, measuredAt: { width: w, height: h },
    transitions: scan.transitions.map((x, i) => ({ kind: x.kind, startMs: t(x.kind === "cut" ? x.from : x.from - 1), endMs: t(x.to), confidence: x.confidence, ...(x.direction ? { direction: x.direction } : {}), from: id(i), to: id(i + 1) })), shots: done, links,
  } satisfies Measurement);
}

function finishShot(v: VideoSource, scan: ShotScan, survey: Survey, i: number, kind: ReturnType<typeof kindOf>, g: ShotWork, w: number, h: number) {
  const span = scan.shots[i]!, id = `s${i + 1}`, t = (f: number) => r1(v.times[f] ?? v.durationMs), unmeasured: Unmeasured[] = [], strategies: MeasuredShot["strategies"] = [], slots: MeasuredShot["slots"] = [], look = survey.shots[i]!, whole = { x: 0, y: 0, w: 1, h: 1 };
  let drafts: Draft[] = [], row: CardRow | null = null, shotKind: MeasuredShot["kind"] = kind.kind;
  const plain = (s: Series, m: Pick<Draft, "kind" | "strategy" | "color"> & Partial<Draft>): Draft => { const box = (k: number): Item => ({ x0: s.x0[k]!, x1: s.x1[k]!, y0: s.y0[k]!, y1: s.y1[k]!, color: m.color, strength: 255, area: (s.x1[k]! - s.x0[k]!) * (s.y1[k]! - s.y0[k]!), kind: m.kind, marks: m.marks ?? 1, parent: -1 }); return { startsBy: s.frames[0] === span.first ? "shot" : "appears", endsBy: s.frames.at(-1) === span.last ? "shot" : "disappears", series: s, order: 0, over: null, appears: s.frames[0] !== span.first, disappears: s.frames.at(-1) !== span.last, parentOf: null, look: box(0), lastLook: box(s.frames.length - 1), ...m }; };
  if (g.frames.length) {
    const lines = g.lines.map((l) => ({ l, r: splitLine({ y0: l.band[0], y1: l.band[1], first: span.first, frames: l.ink }) })).filter((x): x is { l: LineJob; r: LetterLine } => !!x.r);
    if (lines.length < g.lines.length) unmeasured.push({ what: `the single letters of ${g.lines.length - lines.length} line${g.lines.length - lines.length > 1 ? "s" : ""}`, reason: "their letters could not be told apart in too many frames, so each line is given as whole parts" });
    if (g.skipped) unmeasured.push({ what: `the single letters of ${g.skipped} more lines`, reason: `only the first ${g.lines.length} lines of a shot this long are read letter by letter; the others are given as whole parts` });
    row = g.cards ? readCards(g.cards.outlines, w, h) : null;
    if (row && lines.length) row = null;
    const cardRows = g.cards?.rows, taken = (b: PxBox, parent: number) => lines.some(({ l }) => b.y0 >= l.band[0] && b.y1 <= l.band[1]) || (!!row && !!cardRows && b.y0 >= cardRows[0] && b.y1 <= cardRows[1] && (parent >= 0 || b.y1 - b.y0 > h * 0.1));
    drafts = tracksToDrafts(g, span.first, w, h, v.frameMs, taken, unmeasured, v.times);
    if (drafts.length || (!lines.length && !row)) strategies.push({ name: "regions", because: "separate marks and filled areas on a flat ground" });
    lines.forEach(({ l, r }, n) => {
      strategies.push({ name: "letters", because: `line ${n + 1} holds ${r.want} marks whose widths or spacing change; they stood alone in ${r.alone} of ${l.ink.length} frames and were cut apart in ${r.cut}` });
      const color = g.frames[0]!.blobs.find((b) => b.parent < 0 && b.y0 >= l.band[0] && b.y1 <= l.band[1])?.color ?? [0, 0, 0];
      r.letters.forEach((s, j) => drafts.push(plain(s, { kind: "letter", strategy: "letters", color: [...color] as Rgb, notes: [`line ${n + 1}, mark ${j + 1} of ${r.want}`] })));
      if (r.failed.length) unmeasured.push({ what: `line ${n + 1} in ${r.failed.length} frames`, reason: "its letters touched and could not be told apart", startMs: t(r.failed[0]!), endMs: t(r.failed.at(-1)!), box: { x: 0, y: r4(l.band[0] / h), w: 1, h: r4((l.band[1] - l.band[0]) / h) } });
    });
    if (row) {
      strategies.push({ name: "cards", because: row.model ? `${row.ids.length} overlapping cards follow one moving offset within ${(row.error * 100).toFixed(2)}% of the frame` : `overlapping cards, but ${row.reason}, so only their visible pieces are given` });
      for (const cid of row.ids) {
        const s: Series = { frames: [], x0: [], x1: [], y0: [], y1: [], opacity: [], how: [] };
        row.runs.forEach((r, f) => { if (!r.length) return; const c = r.find((x) => x.id === cid), shown = row!.model && cardsShown(row!.offset[f]!, row!.model, row!.window).find((x) => x.id === cid); if (!c && !(shown && shown.seen > w * 0.008)) return; const b = row!.model ? cardBox(cid, row!.offset[f]!, row!.model) : c!, whole = !!c && b.x1 - b.x0 - (c.x1 - c.x0) < 3; s.frames.push(span.first + f); s.x0.push(b.x0); s.x1.push(b.x1); s.y0.push(b.y0); s.y1.push(b.y1); s.opacity.push(1); s.how!.push(row!.model ? (whole ? undefined : "model") : r.length > 1 ? "covered" : undefined); });
        // Its colour is read where the card is largest and whole, not on the first sliver of it.
        let at = 0; s.frames.forEach((_, k) => { const size = (k: number) => (s.x1[k]! - s.x0[k]!) * (s.how![k] ? 0.01 : 1); if (size(k) > size(at)) at = k; });
        const c = g.frames[s.frames[at]! - span.first]!, mid = (s.x0[at]! + s.x1[at]!) / 2; drafts.push(plain(s, { kind: "card", strategy: "cards", color: [...(c.blobs.find((b) => b.surface && b.x0 <= mid && b.x1 >= mid)?.color ?? [0, 0, 0])] as Rgb, order: cid }));
      }
      unmeasured.push({ what: "marks that pass over the cards, such as a cursor, and what is printed on them", reason: "they cannot be told apart from the cards' own pictures" });
      if (!row.model) unmeasured.push({ what: "the covered part of each card", reason: row.reason! });
    }
    if (g.dropped) unmeasured.push({ what: `${g.dropped} marks across the shot`, reason: "more marks than are kept per frame; the picture is too busy to split fully" });
  } else {
    strategies.push({ name: g.titles.length ? "overlay" : "none", because: g.titles.length ? "steady type with a hard edge over a moving picture" : "filmed or fully textured picture, with no steady type found on it" });
    if (g.titles.length) shotKind = "type_over_footage"; if (kind.kind === "footage" || g.titles.length) slots.push({ id: `${id}.slot1`, box: whole, startMs: t(span.first), endMs: t(span.last + 1) });
    unmeasured.push({ what: "motion inside the footage", reason: "filmed pictures cannot be rebuilt from parts; refill the slot", startMs: t(span.first), endMs: t(span.last + 1) }, { what: "type that moves over the footage", reason: "only type that stays in place can be told from the picture behind it" });
    g.titles.forEach((title, n) => { const s: Series = { frames: [], x0: [], x1: [], y0: [], y1: [], opacity: [] }, full = Math.max(...g.shown.map((x) => x[n]!)); g.shown.forEach((x, f) => { if (x[n]! < full * 0.5) return; s.frames.push(span.first + f); s.x0.push(title.x0); s.x1.push(title.x1); s.y0.push(title.y0); s.y1.push(title.y1); s.opacity.push(Math.min(1, x[n]! / full)); }); if (s.frames.length > 1 && med(s.opacity) >= 0.8) drafts.push(plain(s, { kind: "title", strategy: "overlay", color: title.color, marks: title.marks })); });
  }
  const steps = row?.model ? movesOfNumber(row.offset, v.times, span.first, 0.012) : null;
  // Paint order: what lies on a surface is above it; cards by distance from the front.
  const depth = (d: Draft): number => (d.parentOf ? depth(d.parentOf) + 1 : 0);
  drafts.sort((a, b) => a.series.frames[0]! - b.series.frames[0]! || depth(a) - depth(b) || (a.strategy === b.strategy ? 0 : a.strategy < b.strategy ? -1 : 1) || (a.strategy === "letters" || a.strategy === "cards" ? 0 : a.look.y0 - b.look.y0 || a.look.x0 - b.look.x0));
  drafts.forEach((d, n) => { (d as Draft & { id: string }).id = `${id}.p${n + 1}`; });
  const idOf = (d: Draft) => (d as Draft & { id: string }).id, busy = drafts.map((d) => { const s = d.series, out = new Uint8Array(span.last - span.first + 2); s.frames.forEach((f, k) => { if (k && (["x0", "x1", "y0", "y1"] as const).some((c) => Math.abs(s[c][k]! - s[c][k - 1]!) >= 1)) out[f - span.first] = 1; }); return out; });
  const parts: MeasuredPart[] = drafts.map((d, n) => {
    const s = d.series, related = (o: Draft) => o === d.parentOf || o.parentOf === d;
    const c: MoveContext = { times: v.times, w, h, survey, first: span.first, last: span.last, appears: d.appears, disappears: d.disappears, ...(steps && d.kind === "card" ? { rests: steps.rests } : {}), shared: (box, a, b) => drafts.some((o, m) => { if (m === n || related(o)) return false; for (let f = a; f <= b; f++) { if (!busy[m]![f - span.first]) continue; const k = o.series.frames.indexOf(f); if (k >= 0 && o.series.x0[k]! / w < box[2] && o.series.x1[k]! / w > box[0] && o.series.y0[k]! / h < box[3] && o.series.y1[k]! / h > box[1]) return true; } return false; }) };
    const visible: { startMs: number; endMs: number }[] = []; let a = 0; for (let k = 1; k <= s.frames.length; k++) if (k === s.frames.length || s.frames[k]! - s.frames[k - 1]! > 1) { visible.push({ startMs: t(s.frames[a]!), endMs: t(s.frames[k - 1]! + 1) }); a = k; }
    return { id: idOf(d), kind: d.kind, strategy: d.strategy, color: d.color, parent: d.parentOf ? idOf(d.parentOf) : null, stack: d.parentOf || drafts.some((o) => o.parentOf === d) ? depth(d) : d.kind === "title" ? 1 : null, ...(d.marks ? { marks: d.marks } : {}), visible, startsBy: d.startsBy, endsBy: d.endsBy, boxes: s.frames.map((_, k) => sampleOf(s, k, c)), moves: movesOf(idOf(d), s, c), ...((r) => (r.length ? { recolors: r } : {}))(recolorsOf(d, t)), ...(d.letters ? { letters: d.letters } : {}), ...(d.notes ? { notes: d.notes } : {}) };
  });
  // A place that keeps changing while its own box rests holds a moving picture. One that does not is a still, to be made as it is.
  parts.forEach((p, n) => { const s = drafts[n]!.series, area = med(s.x1.map((x, k) => (x - s.x0[k]!) * (s.y1[k]! - s.y0[k]!))) / (w * h); if (p.kind === "picture" && area > 0.015 && filmed(survey, s.frames, p.boxes)) { slots.push({ id: `${id}.slot${slots.length + 1}`, box: { x: p.boxes[0]!.x, y: p.boxes[0]!.y, w: p.boxes[0]!.w, h: p.boxes[0]!.h }, startMs: p.visible[0]!.startMs, endMs: p.visible.at(-1)!.endMs, part: p.id }); } });
  const holds: MeasuredShot["holds"] = []; { let a = span.first; for (let f = span.first + 1; f <= span.last + 1; f++) { const still = f <= span.last && survey.change[f]!.every((x) => x < 200); if (still) continue; if (f - a >= Math.max(4, Math.round(150 / Math.max(1, v.frameMs)))) holds.push({ startMs: t(a), endMs: t(f - 1) }); a = f; } }
  const ground: MeasuredShot["ground"] = []; for (let f = span.first; f <= span.last && g.frames.length; f++) { const c = g.frames[f - span.first]!.ground, last = ground.at(-1); if (!last || Math.max(...c.map((x, n) => Math.abs(x - last.color[n]!))) > 30) ground.push({ t: t(f), color: c }); if (ground.length > 40) { unmeasured.push({ what: "later colours of the ground", reason: "only its first 41 changes are listed", startMs: t(f), endMs: t(span.last + 1), box: whole }); break; } }
  const told = parts.map((p, n): Explainer => {
    // A part is busy where its box or opacity changes, for a tenth of a second around that, and through every move as timed from the pixels.
    const s = drafts[n]!.series, size = span.last - span.first + 1, boxes: Explainer["boxes"][number][] = new Array(size).fill(null), active = new Uint8Array(size), reach = Math.max(2, Math.round(100 / Math.max(1, v.frameMs))), mark = (f: number, by = reach) => { for (let q = Math.max(span.first, f - by); q <= Math.min(span.last, f + by); q++) active[q - span.first] = 1; };
    s.frames.forEach((f, k) => { boxes[f - span.first] = [s.x0[k]! / w, s.y0[k]! / h, s.x1[k]! / w, s.y1[k]! / h]; const back = k && s.frames[k - 1] === f - 1; if (!back && f > span.first) mark(f); if (k + 1 < s.frames.length ? s.frames[k + 1] !== f + 1 : f < span.last) mark(f); if (back && ((["x0", "x1", "y0", "y1"] as const).some((c) => Math.abs(s[c][k]! - s[c][k - 1]!) >= 1) || Math.abs(s.opacity[k]! - s.opacity[k - 1]!) > 0.03)) mark(f); });
    for (const m of p.recolors ?? []) for (let f = span.first; f <= span.last; f++) if (v.times[f]! >= m.startMs - 0.1 && v.times[f]! <= m.endMs + 0.1) mark(f, 1);
    for (const m of p.moves) for (let f = span.first; f <= span.last; f++) if (v.times[f]! >= m.startMs - 0.1 && v.times[f]! <= m.settleMs + 0.1) mark(f, 1);
    return { id: p.id, first: span.first, boxes, active, alive: p.kind === "picture" || !!drafts[n]!.field };
  });
  const pan = shotKind === "graphics" ? panOf(told.filter((_, n) => !drafts[n]!.parentOf && drafts[n]!.kind !== "card" && !drafts[n]!.field), { first: span.cleanFirst, last: span.cleanLast }, v.frameMs) : [];
  const cam = pan.length ? [] : look.camera.filter((m) => (shotKind === "graphics" ? m.explains > 0.5 && m.zoom !== 1 : true)), moving = pan.length > 0 || (shotKind === "graphics" ? cam.length >= 3 : cam.length >= 2);
  if (g.frames.length) {
    const swept = scan.sweeps.map((x) => [x.from, x.to] as const), viewed = [...pan.map((p) => [p.from, p.to + 1] as const), ...(moving ? cam.map((m) => [v.times.findIndex((x) => x >= m.fromMs), v.times.findIndex((x) => x >= m.toMs) + 1] as const) : [])];
    unmeasured.push(...unexplained(survey, { first: span.cleanFirst, last: span.cleanLast }, v.frameMs, told, (f) => [...swept, ...viewed].some(([a, b]) => f >= a && f <= b), t));
  }
  if (cam.length && moving) unmeasured.push({ what: "camera movement", reason: "the whole picture shifts or zooms; the values are a rough reading every quarter second, not a curve" });
  for (const x of scan.sweeps) if (x.from >= span.first && x.to <= span.last) unmeasured.push({ what: "a change of the whole picture", reason: "it fits no known transition; it may be a camera move or a morph", startMs: t(x.from - 1), endMs: t(x.to) });
  const shot: MeasuredShot = {
    id, startMs: t(span.first), endMs: t(span.last + 1), kind: shotKind, confidence: Math.round(kind.confidence * 100) / 100, ground, strategies,
    camera: { moving, spans: pan.length ? pan.map((p) => ({ startMs: t(p.from), endMs: t(p.to), dx: r4(p.dx), dy: r4(p.dy), zoom: r4(p.zoom) })) : moving ? cam.map((m) => ({ startMs: r1(m.fromMs), endMs: r1(m.toMs), dx: r4(m.dx), dy: r4(m.dy), zoom: m.zoom })) : [], ...(pan.length ? { note: "read from the parts: all of them share this shift or zoom, so it may be one camera move or one group; each part's own move holds it too" } : !moving && shotKind !== "graphics" ? { note: "no steady movement of the whole picture was found; small moves are below what this check sees" } : {}) },
    slots, holds, parts, unmeasured,
    ...(row?.model ? { cardRow: { height: r4(row.model.height / h), aspect: r4(row.model.aspect), x: r4(row.model.x / w), y: r4(row.model.y / h), spacing: r4(row.model.spacing / w), depth: r4(row.model.depth), error: r4(row.error), window: [r4(row.window[0] / w), r4(row.window[1] / w)] as [number, number], offset: row.offset.map((u, f): [number, number] => [t(span.first + f), r4(u)]), parts: drafts.filter((d) => d.kind === "card").sort((a, b) => a.order - b.order).map(idOf), moves: steps!.moves } } : {}),
  };
  const alive = (f: number) => drafts.filter((d) => d.series.frames.includes(f)); return { shot, first: alive(span.cleanFirst).map((d): End => ({ id: idOf(d), kind: d.kind, look: d.look })), last: alive(span.cleanLast).map((d): End => ({ id: idOf(d), kind: d.kind, look: d.lastLook })) };
}
