import { boxAt, gap, pathOf, scorePositions, withinLimits, type Path } from "./boxes";
import { inPlace, inTime, TOLERANCE_MS, TOLERANCE_POSITION } from "./energy";
import { partKey, type BoxLimits, type BoxSample, type ScorePart } from "./manifest";
import { hiddenAt, nearestPart, wholeOf, type Layout, type SpecTree } from "./names";
import type { ScorePlan } from "./plan";
import type { ScoreArea, ScoreResult, ScoreRow, ScoreVerdict } from "./run";
import type { Diff } from "./residual";
import { areaLine, BY_EYE, where } from "./words";

export interface MotionTally { matched: number; of: number; /** Neither right nor wrong: it could not be told. */ notMeasured: number }
/** Something that was neither right nor wrong, because it could not be read. Never a thing to change by itself. */
export interface UnreadCheck {
  /** check: a listed check of a part. reference: a place in the reference that the measuring could not read, or a shot with nothing in it to score. footage: a part that plays the reference's own video, which proves nothing. */
  kind: "check" | "reference" | "footage";
  /** The spec's own part, or the measured one with "(measured)" after it when none could be named. Null for the reference. */ part: string | null;
  /** The move, as "fades in". Null for the whole path of a part, and for the reference. */ move: string | null;
  startMs: number; endMs: number; why: string;
}
export interface ScoreSummary {
  verdict: ScoreVerdict;
  /** Timing, travel and size of the main parts. A move counts as matched when it starts and settles on time and its path is right all the way. */
  motion: { moves: MotionTally; /** Whole paths, still parts among them. */ parts: MotionTally };
  /** Things that are missing or too many, and what looks different where the motion is right: colour, font and content. */
  picture: { /** Nothing measured speaks against it. That is no word for the wording, see `unchecked`. */ ok: boolean; faults: number };
  /** Places and times the measuring could not read in the reference. */
  openGaps: number;
  /** What to change, the largest visible fault first. One line per cause, in the spec's own part names. Empty when nothing was found wrong. */
  corrections: string[];
  /** Corrections that were left out: to keep the list short, or because a larger fault of the same part comes first. */
  more: number;
  /** What could not be read, whatever the verdict. A pass has none, and "not_fully_measured" has at least one. */
  unread: UnreadCheck[];
  /** Unread checks that were left out to keep that list short. */
  unreadMore: number;
  /** What measuring cannot tell, in sentences: wording, and the moves that are too small to time. No reason against a pass, and always worth a look. */
  unchecked?: string[];
}
export interface SummaryPair { key: string; name: string; part: string | null; on: string | null; render: string | null; shot: string }
export interface SummaryInput {
  score: ScoreResult; plan: ScorePlan; pairs: readonly SummaryPair[]; captured: Record<string, BoxSample[]>; reference: Record<string, BoxSample[]>; limits: Record<string, BoxLimits>;
  /** What was measured in the render and follows nothing in the reference. */
  spare: readonly { part: string | null; boxes: BoxSample[] }[];
  layout: Layout; tree: SpecTree; frameMs: number; diff: Diff;
  /** Parts that play the reference's own video where it had no footage. */
  unchecked?: string[];
  replayed?: readonly { part: string; startMs: number; endMs: number }[];
}

type Box = Omit<BoxSample, "t">;
type Kind = "missing" | "extra" | "still" | "time" | "way" | "place" | "gone" | "more" | "look" | "colour";
interface Fault {
  kind: Kind; /** The spec's part, or null when none can be told. */ part: string | null; /** Measured pieces with this fault, of all that part has. */ pieces: number; of: number;
  /** How late it starts and settles, for faults of time. */ start: number; end: number;
  from: number; to: number; /** Visible area times ms: what decides the order. */ size: number; /** Where it plays, in both videos. */ box: Box;
  /** All that has to be known about it after its name. */ text: (many: boolean) => string;
  /** Other parts this line speaks for. */ with: string[]; fixed?: string;
  /** Where it is over time, in each of the videos. */ ref: BoxSample[]; got: BoxSample[];
  /** Parts that only look wrong because of this one: it passes over them, or was measured as one with them. */ behind: string[];
  /** Named by the pictures and not by the measuring, whose times are those of the shape it was in. */ blamed?: boolean;
  /** Missing or too many by itself: never told as what another fault looks like. */ firm?: boolean;
  /** Parts of the spec whose writing shows over that place: so it may be there and somewhere else. */ there?: string[] | undefined;
}
/** Shares of a part's own place that differ: less than the first and it can be right, more than the second and it can be wrong. One is only blamed for the other when its share is this many times larger. */
const CLEAN = 0.05, GUILTY = 0.02, CLEARLY = 5, /** Squashed to less than this share of a place, a part cannot be what is wrong all over it. */ SLIVER = 0.02;
const MOST = 8, ALIKE = 50, PICTURE: ReadonlySet<Kind> = new Set(["missing", "extra", "look", "colour"]), TIMED: ReadonlySet<Kind> = new Set(["time", "way", "place", "gone", "more", "still"]);
const ms = (n: number) => Math.round(n), pct = (n: number) => `${(Math.abs(n) * 100).toFixed(1)}% of the frame`, off = (n: number) => `${Math.abs(ms(n))} ms ${n > 0 ? "late" : "early"}`, sooner = (n: number) => `${Math.abs(ms(n))} ms ${n > 0 ? "earlier" : "later"}`, list = (v: readonly string[]) => (v.length < 5 ? v.join(", ") : `${v.slice(0, 3).join(", ")} and ${v.length - 3} more`);
const area = (b: Box) => b.w * b.h, shared = (a: Box, b: Box) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
const hull = (v: readonly Box[]): Box => { let l = Infinity, u = Infinity, r = -Infinity, d = -Infinity; for (const b of v) { l = Math.min(l, b.x); u = Math.min(u, b.y); r = Math.max(r, b.x + b.w); d = Math.max(d, b.y + b.h); } return { x: l, y: u, w: Math.max(0, r - l), h: Math.max(0, d - u) }; };
const span = (v: readonly BoxSample[], from: number, to: number) => v.filter((b) => b.t >= from && b.t <= to), meets = (a: { from: number; to: number }, b: { from: number; to: number }, slack = 0) => a.from <= b.to + slack && b.from <= a.to + slack;
const middle = (b: Box) => [b.x + b.w / 2, b.y + b.h / 2] as const;
/** The larger way a box goes, in words. */
const goes = (dx: number, dy: number) => (Math.abs(dx) >= Math.abs(dy) ? `${dx > 0 ? "right" : "left"} by ${pct(dx)}` : `${dy > 0 ? "down" : "up"} by ${pct(dy)}`);
const worstOf = (r: ScoreRow) => Math.max(Math.abs(r.startOffMs ?? 0), Math.abs(r.endOffMs ?? 0));

export function summarize(input: SummaryInput): ScoreSummary {
  const { score, plan, frameMs } = input, moves: MotionTally = { matched: 0, of: 0, notMeasured: 0 }, whole: MotionTally = { matched: 0, of: 0, notMeasured: 0 }, tally = (t: MotionTally, s: "pass" | "miss" | "unmeasured") => { t.of++; if (s === "pass") t.matched++; if (s === "unmeasured") t.notMeasured++; };
  const byPart = rowsByPart(score.rows);
  // Looks that are off there are a fault of the picture. The move itself was on time.
  for (const r of score.rows) if (r.method !== "box" && r.what && r.status !== "excluded") tally(moves, r.status === "miss" && (r.why === "place" || r.why === "looks") ? "pass" : r.status);
  for (const [key, rows] of byPart) {
    const path = rows.find((r) => !r.what), ref = withinLimits(input.reference[key] ?? [], input.limits[key]), got = withinLimits(input.captured[key] ?? [], input.limits[key]);
    if (path && path.status !== "excluded") tally(whole, path.status);
    for (const r of rows) {
      if (r.position || !r.what || r.status === "excluded") continue; if (r.status !== "pass" || !path || path.status === "pass") { tally(moves, r.status); continue; }
      // On time, on a path that is not right as a whole: it counts where the boxes agree during the move. A path left open although its boxes agree may be another part's.
      const a = r.listedMs[0] - TOLERANCE_MS, b = r.listedMs[1] + TOLERANCE_MS, on = span(ref, a, b), there = path.position?.status === "pass" ? "unmeasured" : scorePositions(on, span(got, a, b), frameMs, { startMs: a, endMs: b }).status;
      tally(moves, there === "pass" ? "pass" : path.status === "miss" && on.length ? "miss" : "unmeasured");
    }
  }

  const { faults, left } = faultsOf(input, byPart), openGaps = score.gaps.filter((g) => g.status === "open").length, shots = plan.manifest.shots ?? [];
  const gates = [...(score.gates.shape.ok ? [] : [`The spec has another shape: ${score.gates.shape.render}, and the reference is ${score.gates.shape.reference}.`]), ...(score.gates.duration.ok ? [] : [`The spec runs ${score.gates.duration.renderMs} ms and the reference ${score.gates.duration.referenceMs} ms. Set durationMs to that.`])];
  const after = (f: Fault) => (f.behind.length ? ` This also changes what shows of ${list(f.behind)}.` : ""), line = (f: Fault) => { if (f.fixed) return f.fixed + after(f); const shot = shots.length > 1 ? shots.find((s) => f.from < s.endMs - frameMs && f.to >= s.startMs)?.id : undefined, who = f.part ?? "Something no part of the spec could be named for", many = f.with.length > 0; return `${who}${many ? ` (with ${list(f.with)})` : f.pieces > 1 && f.of > 1 ? `, ${f.pieces === f.of ? `all ${f.of}` : `${f.pieces} of ${f.of}`} pieces` : ""}${shot ? ` in shot ${shot}` : ""}: ${f.text(many || f.pieces > 1)}${after(f)}`; };
  const shown = faults.slice(0, MOST - gates.length), corrections = [...gates, ...shown.map(line)];
  // A miss always says something, also when no part could be named for it.
  if (score.verdict === "miss" && !corrections.length) corrections.push(...score.instructions.slice(0, 3));
  const unread = unreadOf(input);
  const picture = faults.filter((f) => PICTURE.has(f.kind)).length;
  return { verdict: score.verdict, motion: { moves, parts: whole }, picture: { ok: !picture && score.frame.checked && !score.rows.some((r) => r.status === "unmeasured" && r.why.endsWith(BY_EYE)) && !score.gaps.some((g) => g.reason.endsWith(BY_EYE)), faults: picture }, openGaps, corrections, more: faults.length - shown.length + left, unread: unread.slice(0, MOST), unreadMore: Math.max(0, unread.length - MOST), unchecked: input.unchecked ?? [] };
}
/** Everything left open, one entry each: what plays the reference itself, then the checks of parts, then the reference's own gaps. */
function unreadOf({ score, plan, replayed = [] }: SummaryInput): UnreadCheck[] {
  const end = score.gates.duration.referenceMs, out: UnreadCheck[] = replayed.map((r) => ({ kind: "footage", part: r.part, move: null, startMs: ms(r.startMs), endMs: ms(r.endMs), why: "it plays the reference's own video, which proves nothing. Rebuild that part, or fill it with other footage" }));
  for (const r of score.rows) if (r.status === "unmeasured") out.push({ kind: "check", part: r.part, move: r.what || null, startMs: ms(r.listedMs[0]), endMs: ms(r.listedMs[1]), why: r.why });
  for (const g of score.gaps) if (g.status === "open") out.push({ kind: "reference", part: null, move: null, startMs: ms(g.startMs ?? 0), endMs: ms(g.endMs ?? end), why: `${g.what}${g.box ? `, ${where(g.box)}` : ""}: ${g.reason}` });
  const shots = plan.manifest.shots ?? [], bare = (startMs: number, endMs: number, what: string) => out.push({ kind: "reference", part: null, move: null, startMs: ms(startMs), endMs: ms(Math.min(endMs, end)), why: `nothing in ${what} could be scored, so nothing shows that it matches` });
  for (const s of score.shots) if (!s.counts.pass && !s.counts.miss && !s.counts.unmeasured) { const shot = shots.find((x) => x.id === s.id); bare(shot?.startMs ?? 0, shot?.endMs ?? end, "this shot"); }
  if (!out.length && score.verdict === "not_fully_measured") bare(0, end, "the video");
  return out;
}
const keyOf = (r: Pick<ScoreRow, "part" | "shot">) => partKey({ name: r.part, ...(r.shot === null ? {} : { shot: r.shot }) });
function rowsByPart(rows: readonly ScoreRow[]) { const out = new Map<string, ScoreRow[]>(); for (const r of rows) if (r.method === "box") out.set(keyOf(r), [...(out.get(keyOf(r)) ?? []), r]); return out; }

function faultsOf({ score, plan, pairs, captured, reference, limits, spare, layout, tree, frameMs, diff }: SummaryInput, byPart: ReadonlyMap<string, ScoreRow[]>): { faults: Fault[]; /** Smaller faults of parts that have a larger one. */ left: number } {
  const guilt = guiltOf(diff, layout, tree, frameMs), found: Fault[] = [], wholeName = (p: SummaryPair) => (p.part === null ? null : wholeOf(p.part)), pieces = new Map<string, number>(), idOf = (p: SummaryPair) => `${p.shot}/${wholeName(p) ?? p.name}`; for (const p of pairs) pieces.set(idOf(p), (pieces.get(idOf(p)) ?? 0) + 1);
  const still = (b: Box, from: number, to: number): BoxSample[] => Array.from({ length: 2 + Math.ceil((to - from) / 100) }, (_, i, v = 1 + Math.ceil((to - from) / 100)) => ({ ...b, t: from + ((to - from) * i) / v })), put = (f: Omit<Fault, "with" | "pieces" | "of" | "ref" | "got" | "behind"> & { of?: number; ref?: BoxSample[]; got?: BoxSample[] }) => { const at = still(f.box, f.from, f.to); found.push({ with: [], pieces: 1, of: 1, behind: [], ref: f.kind === "extra" ? [] : at, got: f.kind === "missing" ? [] : at, ...f }); };
  const onArea = (v: readonly BoxSample[], kinds: readonly ScoreArea["kind"][]) => score.areas.filter((x) => kinds.includes(x.kind) && v.some((b) => b.t >= x.fromMs - TOLERANCE_MS && b.t <= x.toMs + TOLERANCE_MS && shared(b, x.box) > 0.1 * Math.min(area(b), area(x.box))));
  const extraRows = new Map<string, ScoreRow[]>(); for (const r of score.rows) if (r.method !== "box" && r.status === "miss") { const k = keyOf({ ...r, part: r.part.split(": ")[0]! }); extraRows.set(k, [...(extraRows.get(k) ?? []), r]); }
  const busy = new Set(pairs.flatMap((p) => { const rows = byPart.get(p.key) ?? []; return p.render && p.part !== null && rows.length && rows.every((r) => r.status === "pass") ? [wholeOf(p.part)] : []; })), usedSpare = new Set<(typeof spare)[number]>(), told = new Set<ScoreRow>();

  const lines = Object.entries(layout).filter(([id]) => tree.text(id)).map(([id, v]) => ({ id, n: wholeOf(id), hidden: v.hidden, path: pathOf(v.content, frameMs) }));
  /** The spec's writing that shows over most of a place while the reference has something there. With a part, only where that one is among it, and then its own boxes. */
  const written = (at: readonly BoxSample[], part: string | null): { parts: string[]; boxes: BoxSample[] } | null => {
    const by = new Map<string, number>(), boxes = at.flatMap((b) => {
      const on = lines.flatMap((l) => { const o = boxAt(l.path, b.t), much = o && !hiddenAt(l.hidden, o.t, frameMs) ? shared(o, b) / (area(b) || 1) : 0; return much > 0.05 ? [{ n: l.n, o: o!, much }] : []; }), own = part === null ? on : on.filter((x) => x.n === part || tree.holders(x.n).includes(part));
      if (!own.length || on.reduce((s, x) => s + x.much, 0) <= 0.4) return []; for (const x of own) by.set(x.n, (by.get(x.n) ?? 0) + x.much); return [{ t: b.t, ...hull(own.map((x) => x.o)) }];
    });
    return boxes.length > 0.6 * at.length ? { parts: [...by].sort((a, b) => b[1] - a[1]).map(([n]) => n), boxes } : null;
  };
  for (const p of pairs) {
    const rows = byPart.get(p.key) ?? [], ref = withinLimits(reference[p.key] ?? [], limits[p.key]), got = withinLimits(captured[p.key] ?? [], limits[p.key]), of = pieces.get(idOf(p))!, first = ref[0], last = ref.at(-1); if (!first || !last) continue; let part = wholeName(p);
    if (!p.render) {
      if (!rows.some((r) => r.status === "miss")) continue; const size = ref.reduce((s, b) => s + area(b), 0) * frameMs, box = hull(ref);
      // The picture found it in another place: then it goes by the part that lies there, and is not a missing one.
      const went = part === null ? score.areas.find((x) => x.dx !== undefined && x.kind !== "extra" && Math.min(x.toMs, last.t) - Math.max(x.fromMs, first.t) > 0.6 * (last.t - first.t) && shared(x.box, box) > 0.6 * area(box)) : undefined, there = went && lying(layout, tree, ref.map((b) => ({ ...b, x: b.x + went.dx!, y: b.y + went.dy! })), frameMs);
      if (went && there && Math.abs(went.dx!) < there.w && Math.abs(went.dy!) < there.h) { const { dx = 0, dy = 0 } = went; put({ part: there.part, of, ref, got: ref.map((b) => ({ ...b, x: b.x + dx, y: b.y + dy })), kind: "place", start: dx, end: dy, from: first.t, to: last.t, size, box, text: (many) => `${many ? "are" : "is"} ${asideText(dx, dy)} from ${ms(first.t)} to ${ms(last.t)} ms.` }); continue; }
      if (part === null) part = unseen(layout, tree, ref, box, busy);
      // Both show something there, so it is not missing: the pictures say what differs.
      if (part === null && score.areas.some((x) => x.kind === "different" && shared(x.box, box) > 0.6 * area(box) && Math.min(x.toMs, last.t) - Math.max(x.fromMs, first.t) > 0.6 * (last.t - first.t))) continue;
      const twin = twinOf(part, ref, spare.filter((s) => !usedSpare.has(s))); if (twin && part === null) part = wholeOf(twin.part!); const base = { part, of, ref, got: [] as BoxSample[] }, way = gap(first, last) > TOLERANCE_POSITION ? `, first ${where(first)} and last ${where(last)}` : `, ${where(last)}`;
      if (twin) { usedSpare.add(twin); const a = twin.boxes[0]!, z = twin.boxes.at(-1)!; const at = differing(ref, twin.boxes, frameMs, TOLERANCE_POSITION), with0 = at.from > first.t + 2 * TOLERANCE_MS; put({ ...base, got: [...twin.boxes], kind: "place", start: 0, end: 0, from: with0 ? at.from : first.t, to: last.t, size, box: hull([...ref, ...twin.boxes]), text: () => with0 ? `goes another way from ${ms(at.from)} ms on: it ends ${where(z)}, and the reference ends ${where(last)}.` : `should be on screen from ${ms(first.t)} to ${ms(last.t)} ms${way}. It shows from ${ms(a.t)} to ${ms(z.t)} ms, first ${where(a)} and last ${where(z)}.` }); continue; }
      const other = part === null ? elsewhere(layout, tree, ref, busy, frameMs) : null, late = rows.find((r) => r.why === "timing" && r.status === "miss");
      // What is far larger, as a line of letters it lies on, is not what is missing.
      const alike = (a: number, b: number) => a > 0.4 * b && a < 4 * b, mover = part === null && !other ? guilt.culprit(null, box, first.t, last.t) : null;
      if (mover && !mover.hidden && !busy.has(mover.part) && guilt.moves(mover.part, first.t - 150, last.t + 150) && alike(area(guilt.placed(mover.part, first.t, last.t) ?? box), area(ref[ref.length >> 1]!))) { put({ ...base, part: mover.part, got: span(layout[mover.part]?.own ?? [], first.t, last.t), kind: late ? "time" : "place", start: late?.startOffMs ?? 0, end: late?.endOffMs ?? 0, from: first.t, to: last.t, size, box, text: (many) => late ? `${timeText(late.startOffMs!, late.endOffMs!, undefined, many)} It should run from ${ms(late.refMs![0])} to ${ms(late.refMs![1])} ms.` : `is not where the reference has it from ${ms(first.t)} to ${ms(last.t)} ms${way}.` }); continue; }
      // The spec has one part that should be there and is outside the frame.
      const away = part === null && !other ? absent(layout, tree, busy, first.t, last.t) : null; if (away) { put({ ...base, part: away, kind: "place", start: 0, end: 0, from: first.t, to: last.t, size, box, text: () => `should be on screen from ${ms(first.t)} to ${ms(last.t)} ms${way}. The spec has it outside the frame for most of that time.` }); continue; }
      // It is right there in the page: what is wrong is how it looks, and the pictures say how.
      if (other?.how === "same") { if (!onArea(ref, ["different"]).length) put({ ...base, part: other.part, got: other.boxes, kind: "look", start: 0, end: 0, from: first.t, to: last.t, size, box, text: () => `looks different from the reference from ${ms(first.t)} to ${ms(last.t)} ms${way}. Check font, colour, size and content.` }); continue; }
      if (other?.how === "time") { const { start, end } = other; put({ ...base, part: other.part, got: other.boxes, kind: "time", start, end, from: Math.min(first.t, first.t + start), to: Math.max(last.t, last.t + end), size, box: hull([...ref, ...other.boxes]), text: (many) => `${timeText(start, end, undefined, many)} It should go ${where(first).replace(/^in |^at /, "from ")} to ${where(last).replace(/^in |^at /, "")} from ${ms(first.t)} to ${ms(last.t)} ms.` }); continue; }
      if (other) { const a = other.boxes[0]!, z = other.boxes.at(-1)!; put({ ...base, part: other.part, got: other.boxes, kind: "place", start: 0, end: 0, from: first.t, to: last.t, size, box: hull([...ref, ...other.boxes]), text: () => `should be on screen from ${ms(first.t)} to ${ms(last.t)} ms${way}. The spec has it from ${ms(a.t)} to ${ms(z.t)} ms, first ${where(a)} and last ${where(z)}.` }); continue; }
      // The measuring has another piece there, and the picture does not differ: nothing is missing.
      if (part === null && !guilt.differs(box, first.t, last.t)) { put({ ...base, kind: "time", part: guilt.passing(box, first.t, last.t), start: 0, end: 0, from: first.t, to: last.t, size: size * 0.01, box, text: () => `was measured in other pieces than the reference from ${ms(first.t)} to ${ms(last.t)} ms, where the picture itself is within the limits.` }); continue; }
      const on = part === null ? [] : span(layout[part]?.own ?? [], first.t, last.t), known = on.length > 0 && on.filter((b) => layout[part!]!.hidden.has(b.t)).length > 0.5 * on.length;
      const here = known ? null : written(ref, part); if (here && part !== null) { const a = here.boxes[0]!, z = here.boxes.at(-1)!; put({ ...base, got: here.boxes, kind: "place", start: 0, end: 0, from: first.t, to: last.t, size, box, text: (many) => `${many ? "are" : "is"} not where the reference has ${many ? "them" : "it"} from ${ms(first.t)} to ${ms(last.t)} ms${way}. The spec has ${many ? "them" : "it"} first ${where(a)} and last ${where(z)}.` }); continue; }
      put({ ...base, kind: "missing", start: 0, end: 0, from: first.t, to: last.t, size, box, ...(part === null ? { there: here?.parts ?? [], fixed: notThere({ from: first.t, to: last.t, box, there: here?.parts }, way) } : {}), text: () => `missing from the picture. The reference shows it from ${ms(first.t)} to ${ms(last.t)} ms${way}. ${known ? "The spec has this part there, so check its opacity, its colour and what lies over it" : "Put it there"}.` }); continue;
    }
    const base = { part, of, ref, got }, timed = rows.filter((r) => !r.position && r.status === "miss"), extra = (extraRows.get(p.key) ?? []).filter((r) => r.why === "timing" || r.why === "does not move" || r.why === "does not change"), whole = rows.find((r) => r.position)?.position, wrong = whole?.status === "miss" && rows.some((r) => r.position && r.status === "miss"); if (!timed.length && !extra.length && !wrong) continue; for (const r of extra) told.add(r);
    const diff = differing(ref, got, frameMs), box = hull([...ref, ...got]), late = (start: number, end: number, r?: ScoreRow, more = 0) => {
      const from = r ? Math.min(r.listedMs[0], r.listedMs[0] + start) : diff.from, to = r ? Math.max(r.listedMs[1], r.listedMs[1] + end) : diff.to, run = r ? ` It should run from ${ms((r.refMs ?? r.listedMs)[0])} to ${ms((r.refMs ?? r.listedMs)[1])} ms.` : "";
      put({ ...base, kind: "time", start, end, from, to, size: Math.max(diff.size, (Math.max(Math.abs(start), Math.abs(end)) * area(ref[ref.length >> 1]!)) / 4), box, text: (many) => timeText(start, end, r?.what, many) + (run || ` That is its whole path, from ${ms(from)} to ${ms(to)} ms.`) + (more > 0 ? ` ${more} more of its moves ${more > 1 ? "are" : "is"} off in time.` : "") });
    };
    const lateRows = [...timed, ...extra].filter((r) => r.why === "timing").sort((a, b) => worstOf(b) - worstOf(a)), stills = [...timed, ...extra].filter((r) => r.why !== "timing" && r.refMs);
    // The same path at another time says most. Then a move that goes another way, one that is not there, and the times of single moves.
    if (whole && wrong && whole.lateMs !== null) { late(whole.lateMs, whole.lateMs, rows.find((r) => !r.position && r.what)); continue; }
    const turned = rows.filter((r) => !r.position && r.what && r.status !== "excluded").map((r) => { const [a, b] = r.listedMs, v = [ref, got].map((s) => { const on = span(s, a - frameMs, b + frameMs), x = on[0], y = on.at(-1); if (!x || !y) return null; const p = middle(x), q = middle(y); return [q[0] - p[0], q[1] - p[1]] as const; }); return { r, v }; }).find(({ v: [a, b] }) => a && b && Math.hypot(...a) > 0.04 && Math.hypot(...b) > 0.04 && a[0] * b[0] + a[1] * b[1] < 0.3 * Math.hypot(...a) * Math.hypot(...b));
    if (wrong && turned) { const { r, v } = turned, a = v[0]!, b = v[1]!; put({ ...base, kind: "way", start: 0, end: 0, from: r.listedMs[0], to: r.listedMs[1], size: diff.size, box, text: () => `goes the wrong way from ${ms(r.listedMs[0])} to ${ms(r.listedMs[1])} ms: ${goes(...b)}, where the reference goes ${goes(...a)}.` }); continue; }
    if (stills.length) { const r = stills[0]!; put({ ...base, kind: "still", start: 0, end: 0, from: r.listedMs[0], to: r.listedMs[1], size: Math.max(diff.size, area(last) * (r.listedMs[1] - r.listedMs[0])), box, text: (many) => `${many ? "do" : "does"} nothing where the reference has "${r.what}", from ${ms(r.refMs![0])} to ${ms(r.refMs![1])} ms. Add this move.${stills.length > 1 ? ` ${stills.length - 1} more of its moves are missing.` : ""}` }); continue; }
    if (lateRows.length) { const r = lateRows[0]!; late(r.startOffMs!, r.endOffMs!, r, lateRows.length - 1); continue; }
    if (!whole || !wrong) continue; const w = whole.worst;
    if (w && !inPlace(w.error)) {
      const diff = differing(ref, got, frameMs, TOLERANCE_POSITION);
      const much = whole.meanError > TOLERANCE_POSITION, sides = ([[w.dx, "too far right", "too far left"], [w.dy, "too low", "too high"], [w.dw, "too wide", "too narrow"], [w.dh, "too tall", "too short"]] as const).filter(([n]) => Math.abs(n) > 0.01).sort((a, b) => Math.abs(b[0]) - Math.abs(a[0])).slice(0, 2).map(([n, plus, minus]) => `${pct(n)} ${n > 0 ? plus : minus}`).join(" and ");
      put({ ...base, kind: "place", start: w.dx, end: w.dy, from: diff.from, to: diff.to, size: diff.size, box, text: (many) => `${many ? "are" : "is"} ${sides || "in the wrong place"}${much ? ` most of the time from ${ms(diff.from)} to ${ms(diff.to)} ms, furthest` : ""} at ${ms(w.t)} ms.` }); continue;
    }
    if (whole.missing) put({ ...base, kind: "gone", start: 0, end: 0, from: whole.missingAt!, to: whole.missingAt! + whole.missing * frameMs, size: whole.missing * frameMs * area(last), box, text: () => `not on screen for ${ms(whole.missing * frameMs)} ms in all where the reference shows it, first at ${ms(whole.missingAt!)} ms. Keep it on screen.` });
    else if (whole.extra) put({ ...base, kind: "more", start: 0, end: 0, from: whole.extraAt!, to: whole.extraAt! + whole.extra * frameMs, size: whole.extra * frameMs * area(last), box, text: () => `on screen for ${ms(whole.extra * frameMs)} ms in all where the reference does not show it, first at ${ms(whole.extraAt!)} ms. Hide it then.` });
  }

  found.splice(0, found.length, ...found.map((f) => blame(f, guilt, score.areas, layout, tree, frameMs, (at) => written(at, null) !== null)));
  found.splice(0, found.length, ...found.map((f) => asLook(f, found, layout, tree, frameMs)));
  const rois = new Map(plan.manifest.parts.map((p: ScorePart) => [partKey(p), p.roi])), known = new Set(pairs.map((p) => p.key));
  for (const r of score.rows) {
    if (r.method === "box" || r.status !== "miss" || told.has(r) || known.has(keyOf({ ...r, part: r.part.split(": ")[0]! })) && (r.why === "place" || r.why === "looks" || r.why === "amount" || r.why === "does not stay")) continue;
    const pair = pairs.find((p) => p.key === keyOf({ ...r, part: r.part.split(": ")[0]! })), roi = rois.get(keyOf(r)) ?? [0, 0, 1, 1], box = pair ? hull(reference[pair.key]!) : { x: roi[0], y: roi[1], w: roi[2] - roi[0], h: roi[3] - roi[1] }; if (!pair && r.why === "place") continue;
    const timing = r.why === "timing", still = r.why === "does not move" || r.why === "does not change", length = r.listedMs[1] - r.listedMs[0], size = area(box) * (timing ? worstOf(r) : Math.max(length, frameMs)) * (pair ? 1 : 0.5);
    put({ part: pair ? wholeName(pair) : r.part, kind: timing ? "time" : still ? "still" : "look", start: r.startOffMs ?? 0, end: r.endOffMs ?? 0, from: r.listedMs[0], to: r.listedMs[1], size, box, text: (many) => (timing ? `${timeText(r.startOffMs!, r.endOffMs!, r.what, many)} It should run from ${ms(r.refMs![0])} to ${ms(r.refMs![1])} ms.` : still ? `nothing changes where the reference has "${r.what}", from ${ms(r.refMs![0])} to ${ms(r.refMs![1])} ms. Add this.` : `${r.what ? `"${r.what}" ` : ""}looks different from the reference around ${ms(r.brokenAt ?? r.listedMs[0])} ms.`) });
  }

  // Where the pictures differ although no part of it was found to move wrongly, or something is there that should not be.
  const moved = found.filter((f) => TIMED.has(f.kind) || f.kind === "missing"), names = new Map(pairs.map((p) => [p.key, wholeName(p)])), looks = new Map<string, { part: string | null; areas: ScoreArea[] }>();
  const explained = (x: ScoreArea, part: string | null) => moved.find((f) => { const t = Math.min(x.toMs, f.to + 150) - Math.max(x.fromMs, f.from - 150), long = Math.max(frameMs, x.toMs - x.fromMs); return t >= 0.6 * Math.min(long, Math.max(frameMs, f.to - f.from)) && t >= 0.4 * long && ((part !== null && f.part === part) || covers(f, x) > 0.5); });
  /** How much of a place something fills while it is there: its boxes one by one, not its whole way at once. */
  const covers = (f: Fault, x: ScoreArea) => { if (!x.colour && x.kind !== "different") return shared(x.box, f.box) / area(x.box); const on = span([...f.ref, ...f.got], x.fromMs, x.toMs); return on.reduce((s, b) => s + shared(b, x.box), 0) / Math.max(1, on.length) / area(x.box); };
  /** The spec's part that the reference does not have at all: nothing measured there goes by it, its own place is filled for most of its life by what the reference lacks, and nothing of that size is missing instead. */
  const inside = (p: string, h: string) => p === h || tree.holders(p).includes(h), called = new Set(pairs.map(wholeName));
  const lies = (q: string, at: readonly BoxSample[]) => Math.max(0, ...Object.entries(layout).filter(([id]) => wholeOf(id) === q).map(([id, v]) => { const path = pathOf(tree.text(id) ? v.content : v.own, frameMs); return at.reduce((s, b) => { const o = boxAt(path, b.t), both = o ? shared(o, b) : 0; return s + (o ? both / (area(o) + area(b) - both || 1) : 0); }, 0) / Math.max(1, at.length); }));
  // Parts that start in one place can be taken for each other. The one that covers it is the right name.
  const used = pairs.flatMap((p) => { const n = wholeName(p), at = reference[p.key] ?? []; if (n === null) return []; const own = lies(n, at); return [own >= 0.4 ? n : tree.parts.find((q) => tree.drawn(q) && !called.has(q) && lies(q, at) >= Math.max(0.4, CLEARLY * own)) ?? n]; });
  /** What was measured as one shape with this and is right beside it comes after it. */
  const beside = (x: ScoreArea) => { for (const f of found) if (f.part !== null && TIMED.has(f.kind) && meets(f, { from: x.fromMs, to: x.toMs }) && guilt.cleanBeside(f.part, x.box, x.fromMs, x.toMs)) f.size *= 0.1; };
  const tooMany = (x: ScoreArea): string | null => {
    if (x.kind === "missing" || x.colour || x.lateMs !== undefined || score.areas.some((o) => o.kind === "missing" && area(o.box) > 0.3 * area(x.box) && Math.min(o.toMs, x.toMs) - Math.max(o.fromMs, x.fromMs) > 0.5 * (x.toMs - x.fromMs))) return null;
    const fits = tree.parts.filter((p) => {
      if (!tree.drawn(p) || used.some((u) => inside(u, p))) return false; const all = Object.entries(layout).filter(([id]) => wholeOf(id) === p).flatMap(([id, v]) => (tree.text(id) ? v.content : v.own).filter((b) => !v.hidden.has(b.t))), on = span(all, x.fromMs, x.toMs); if (!on.length || on.length < 0.6 * all.length) return false; const h = hull(on);
      if (on.reduce((s, b) => s + shared(b, x.box) / (area(b) || 1), 0) < 0.6 * on.length || shared({ x: h.x - diff.cw, y: h.y - diff.ch, w: h.w + 2 * diff.cw, h: h.h + 2 * diff.ch }, x.box) < 0.9 * area(x.box)) return false;
      // Found again less than its own size away, it is there and out of place.
      if (x.kind === "different" && x.dx !== undefined && Math.abs(x.dx) < Math.min(h.w, x.box.w) && Math.abs(x.dy!) < Math.min(h.h, x.box.h)) return false;
      // On a surface it may only have another colour. What was measured there has to be the reference's shape with this part added.
      return x.kind === "extra" || found.some((f) => f.part !== null && inside(f.part, p) && f.blamed && f.kind === "place" && f.ref.length > 0 && f.got.length > 0 && (() => { const g = pathOf(f.got, frameMs), mine = pathOf([...on].sort((a, b) => a.t - b.t), frameMs), at = f.ref.flatMap((r) => { const a = boxAt(g, r.t), b = boxAt(mine, r.t); return a && b ? [gap(hull([r, b]), a) <= TOLERANCE_POSITION && gap(r, a) > TOLERANCE_POSITION] : []; }); return at.length > 3 && at.filter(Boolean).length > 0.6 * at.length; })());
    }), top = fits.at(-1); return top === undefined ? null : ([...tree.holders(top)].reverse().find((h) => fits.includes(h)) ?? top);
  };
  /** The line of writing that is there all the while and that this is a small piece of: then its letters have another shape there, and nothing is missing or too much. */
  const strips = new Set<ScoreArea>(), apart = pairs.filter((p) => p.part === null && !p.render).map((p) => reference[p.key] ?? []);
  const letters = (x: ScoreArea, part: string | null): string | null => {
    // The reference has a thing of its own there.
    if (x.kind !== "extra" && apart.some((v) => { const on = span(v, x.fromMs, x.toMs); return on.length > 0 && on.filter((b) => shared(b, x.box) > 0.5 * (area(b) + area(x.box) - shared(b, x.box))).length > 0.5 * on.length; })) return null; const at = still(x.box, x.fromMs, x.toMs), on = lines.flatMap((l) => { const v = at.flatMap((b) => { const o = boxAt(l.path, b.t); return o && !hiddenAt(l.hidden, o.t, frameMs) && shared(o, b) > 0.6 * area(b) && area(b) < 0.5 * area(o) ? [area(o)] : []; }); return v.length > 0.8 * at.length ? [{ n: l.n, size: Math.min(...v) }] : []; }).sort((a, b) => a.size - b.size);
    return on.some((l) => l.n === part) ? part : x.kind === "different" ? null : on.find((l) => part === null || tree.text(part) || tree.holders(l.n).includes(part))?.n ?? null;
  };
  for (const listed of score.areas) {
    const over = tooMany(listed); if (over !== null) { found.splice(0, found.length, ...found.filter((f) => f.part === null || !inside(f.part, over))); beside(listed); put({ part: over, kind: "extra", firm: true, start: 0, end: 0, from: listed.fromMs, to: listed.toMs, size: listed.size * (listed.toMs - listed.fromMs + frameMs), box: listed.box, text: (many) => `${many ? "show" : "shows"}, and the reference has nothing there from ${ms(listed.fromMs)} to ${ms(listed.toMs)} ms, ${where(listed.box)}. Take ${many ? "them" : "it"} away then.` }); continue; }
    const x = { ...listed }, owner = ownerOf(x, reference, captured, names, layout, tree, frameMs), line = letters(x, owner), part = line ?? owner, by = explained(x, part), alone = by && line === null && by.part !== null && by.kind === "place" && (x.kind === "missing" || x.kind === "extra") && x.dx === undefined && x.lateMs === undefined && guilt.joined([...by.ref, ...by.got]) && guilt.cleanBeside(by.part, x.box, x.fromMs, x.toMs);
    // The page has a part there that is still see-through when this ends: it is not late, it is not shown.
    const shut = x.kind === "missing" && x.dx === undefined && x.lateMs === undefined && (!by || TIMED.has(by.kind)) ? unseen(layout, tree, still(x.box, x.fromMs, x.toMs), x.box, busy) : null;
    if (shut && Object.entries(layout).some(([id, v]) => wholeOf(id) === shut && v.hidden.has(boxAt(pathOf(v.own, frameMs), x.toMs)?.t ?? -1))) { put({ part: shut, kind: "missing", firm: true, start: 0, end: 0, from: x.fromMs, to: x.toMs, size: x.size * (x.toMs - x.fromMs + frameMs), box: x.box, text: () => `missing from the picture. The reference shows it from ${ms(x.fromMs)} to ${ms(x.toMs)} ms, ${where(x.box)}. The spec has this part there, so check its opacity, its colour and what lies over it.` }); continue; }
    // The part that was measured there is right in the pictures, so this is a thing of its own.
    const there = x.kind === "missing" ? written(still(x.box, x.fromMs, x.toMs), null)?.parts : undefined;
    if (alone) { beside(x); put({ part: null, kind: x.kind === "extra" ? "extra" : "missing", firm: true, start: 0, end: 0, from: x.fromMs, to: x.toMs, size: x.size * (x.toMs - x.fromMs + frameMs), box: x.box, there, fixed: x.kind === "missing" ? notThere({ from: x.fromMs, to: x.toMs, box: x.box, there }) : areaLine({ ...x, parts: [], shot: null }).replace("nothing in the key: ", "").replace(/^\w/, (c) => c.toUpperCase()), text: () => "" }); continue; }
    if (by) { if (by.kind === "missing" && by.part === null && x.kind !== "extra") { by.box = hull([by.box, x.box]); by.ref = [...by.ref, ...still(x.box, x.fromMs, x.toMs)]; } continue; }
    // Where the page draws nothing at all, there cannot be too much of anything.
    if (x.kind === "extra" && !Object.entries(layout).some(([id, v]) => tree.drawn(id) && v.own.some((b) => b.t >= x.fromMs && b.t <= x.toMs && !v.hidden.has(b.t) && shared(b, x.box) > 0.3 * area(x.box)))) x.kind = "missing";
    const long = x.toMs - x.fromMs + frameMs, size = x.size * long; if (line !== null) strips.add(x);
    if (x.lateMs !== undefined) { const by = x.lateMs; put({ part, kind: "time", start: by, end: by, from: x.fromMs, to: x.toMs, size, box: x.box, text: () => `what shows ${where(x.box)} is ${off(by)} from ${ms(x.fromMs)} to ${ms(x.toMs)} ms. Move it ${sooner(by)}.` }); continue; }
    if (part === null) { const kind = x.kind === "different" ? (x.colour ? "colour" : "look") : x.kind; put({ part, kind, start: 0, end: 0, from: x.fromMs, to: x.toMs, size, box: x.box, there, fixed: kind === "missing" ? notThere({ from: x.fromMs, to: x.toMs, box: x.box, there }) : areaLine({ ...x, parts: [], shot: null }).replace("nothing in the key: ", "").replace(/^\w/, (c) => c.toUpperCase()), text: () => "" }); continue; }
    const id = `${x.shot}/${part}`, had = looks.get(id) ?? { part, areas: [] }; had.areas.push(x); looks.set(id, had);
  }
  // One line for a part that looks wrong, however many patches of it differ. Where its own path was right it is there and in its place, so only its look is left.
  for (const { part, areas } of looks.values()) {
    const from = Math.min(...areas.map((x) => x.fromMs)), to = Math.max(...areas.map((x) => x.toMs)), box = hull(areas.map((x) => x.box)), own = part === null || !busy.has(part) ? null : guilt.placed(part, from, to), there = own !== null && shared(own, box) > 0.6 * area(own), only = areas.every((x) => x.colour) ? "colour" : !there && areas.every((x) => x.kind === areas[0]!.kind) ? areas[0]!.kind : "different", size = areas.reduce((s, x) => s + x.size * (x.toMs - x.fromMs + frameMs), 0), shift = there ? undefined : areas.find((x) => x.dx !== undefined && !strips.has(x));
    const spared = only === "extra" && spare.some((s) => s.part !== null && wholeOf(s.part) === part), drawn = (only === "missing" || only === "extra") && areas.every((x) => strips.has(x)), kind: Kind = only === "different" || drawn ? "look" : only;
    // A strip no wider than one cell along its own edge is that edge a little off, not a thing to take away or to add.
    const at = part === null ? null : guilt.placed(part, from, to), touches = (a: number, b: number, least: number) => Math.abs(a - b) <= least * 1.5, edge = !at || (kind !== "extra" && kind !== "missing") ? null : box.w <= diff.cw * 1.01 && at.w > 3 * box.w ? (touches(at.x, box.x, diff.cw) ? "left" : touches(at.x + at.w, box.x + box.w, diff.cw) ? "right" : null) : box.h <= diff.ch * 1.01 && at.h > 3 * box.h ? (touches(at.y, box.y, diff.ch) ? "top" : touches(at.y + at.h, box.y + box.h, diff.ch) ? "bottom" : null) : null;
    put({ part, kind, start: 0, end: 0, from, to, size, box, text: (many) => { const when = `from ${ms(from)} to ${ms(to)} ms, ${where(box)}`; if (edge) return `the ${edge} edge is a little off ${when}. Move that edge to where the reference has it, by less than ${pct(edge === "left" || edge === "right" ? diff.cw : diff.ch)}.`; if (drawn) return `${many ? "are" : "is"} there, but the reference shows ${only === "missing" ? "more" : "less"} ${when}. Check font, size and content.`; return only === "colour" ? `${many ? "have" : "has"} another colour than the reference ${when}. Take the colour from the reference.` : only === "missing" ? `something the reference shows there is missing ${when}.` : only === "extra" ? `${spared ? "shows, and the reference has nothing there" : "shows something the reference does not have"} ${when}. Take it away then.` : shift ? `${many ? "are" : "is"} ${asideText(shift.dx!, shift.dy!)} ${when}.` : `looks different from the reference ${when}. Check font, colour, size and content.`; } });
  }
  return causes(found, pairs, tree, layout, frameMs);
}
function timeText(start: number, end: number, what: string | undefined, many: boolean): string {
  const s = many ? "" : "s", at = what ? `"${what}" ` : "";
  if (Math.abs(start - end) <= ALIKE) { const by = (start + end) / 2; return `${at}${what ? "is" : many ? "are" : "is"} ${off(by)}. Move ${many ? "them" : "it"} ${sooner(by)}.`; }
  return `${at}${[inTime(start) ? `start${what ? "s" : s} on time` : `start${what ? "s" : s} ${off(start)}`, inTime(end) ? `settle${what ? "s" : s} on time` : `settle${what ? "s" : s} ${off(end)}`].join(" and ")}, so it takes ${Math.abs(ms(end - start))} ms too ${end > start ? "long" : "short"}.`;
}
/** Missing, as far as the spec's own writing does not fill that place: then it may as well be there and in another place. */
const notThere = (f: Pick<Fault, "from" | "to" | "box" | "there">, way = `, ${where(f.box)}`) => { const at = `what the reference has from ${ms(f.from)} to ${ms(f.to)} ms${way}.`; return f.there?.length ? `Missing or in another place: ${at} The spec has ${list(f.there)} there. Check where ${f.there.length > 1 ? "they are" : "it is"} then, and add what is not there.` : `Missing: no part of the spec shows ${at} Add it.`; };
/** What one of its places is off by, in words. */
const asideText = (dx: number, dy: number) => ([[dx, "too far right", "too far left"], [dy, "too low", "too high"]] as const).filter(([n]) => Math.abs(n) > 0.01).sort((a, b) => Math.abs(b[0]) - Math.abs(a[0])).map(([n, plus, minus]) => `${pct(n)} ${n > 0 ? plus : minus}`).join(" and ") || "a little out of place";
/** The spec's part that is laid out there and fully see-through: the reference shows it, so it is not one to add. */
function unseen(layout: Layout, tree: SpecTree, ref: readonly BoxSample[], box: Box, busy: ReadonlySet<string>): string | null {
  const a = ref[0]!.t, z = ref.at(-1)!.t, shut = (id: string) => { const v = layout[id]; if (!v?.hidden.size) return false; const on = span(v.own, a, z); return on.length > 0 && on.filter((b) => v.hidden.has(b.t)).length > 0.8 * on.length; };
  const id = Object.keys(layout).filter((p) => tree.drawn(p) && !busy.has(wholeOf(p)) && shut(p) && shared(hull(span(layout[p]!.own, a, z)), box) > 0.8 * area(box)).sort((p, q) => area(layout[p]!.own[0]!) - area(layout[q]!.own[0]!))[0]; return id === undefined ? null : wholeOf(id);
}
/** The spec's part that lies right there in the page, or that this is a piece of, with its size. */
function lying(layout: Layout, tree: SpecTree, at: readonly BoxSample[], frameMs: number): { part: string; w: number; h: number } | null {
  const drawn = Object.keys(layout).filter((p) => tree.drawn(p)), mid = at[at.length >> 1]!, box = (id: string) => { const v = tree.text(id) ? layout[id]!.content : layout[id]!.own; return boxAt(pathOf(v, frameMs), mid.t); };
  const id = nearestPart(layout, drawn, at, frameMs, TOLERANCE_POSITION) ?? drawn.filter((p) => { const b = tree.text(p) ? box(p) : null; return b && shared(b, mid) > 0.8 * area(mid); }).sort((a, b) => area(box(a)!) - area(box(b)!))[0]; if (id === undefined) return null;
  const b = box(wholeOf(id)) ?? box(id) ?? mid; return { part: wholeOf(id), w: b.w, h: b.h };
}
/** A piece of the render that nothing in the reference was paired with, for a part of the reference that nothing was found for: one of the same part, or without a name one of the same size at the same time. */
function twinOf(part: string | null, ref: readonly BoxSample[], spare: SummaryInput["spare"]): SummaryInput["spare"][number] | undefined {
  const own = spare.filter((s) => s.part !== null && s.boxes.length > 3); if (part !== null) return own.find((s) => wholeOf(s.part!) === part);
  const mid = (v: readonly BoxSample[]) => v[v.length >> 1]!, size = mid(ref), a = ref[0]!.t, z = ref.at(-1)!.t, off = (s: (typeof own)[number]) => { const b = mid(s.boxes); return Math.max(Math.abs(Math.log((b.w + 0.01) / (size.w + 0.01))), Math.abs(Math.log((b.h + 0.01) / (size.h + 0.01)))); };
  return own.filter((s) => { const b = s.boxes[0]!.t, y = s.boxes.at(-1)!.t; return Math.min(y, z) - Math.max(a, b) > 0.6 * Math.max(y - b, z - a) && off(s) < 0.5; }).sort((p, q) => off(p) - off(q))[0];
}
/**
 * Looks in the page for something the reference shows and the render was not found to: a part that lies right there, one that
 * goes the same way at another time, or one of that size that moves meanwhile. Parts that were found right are left out.
 */
function elsewhere(layout: Layout, tree: SpecTree, ref: readonly BoxSample[], busy: ReadonlySet<string>, frameMs: number): { part: string; boxes: BoxSample[]; how: "same" | "time" | "size"; start: number; end: number } | null {
  const FAR = 1500, a = ref[0]!.t, z = ref.at(-1)!.t, every = Math.max(1, Math.ceil(ref.length / 24)), at = ref.filter((_, i) => i % every === 0), mid = (v: readonly number[]) => [...v].sort((x, y) => x - y)[v.length >> 1] ?? 0, travels = gap(ref[0]!, ref.at(-1)!) > TOLERANCE_POSITION;
  const sizeOf = (v: readonly BoxSample[]) => ({ w: mid(v.map((b) => b.w)), h: mid(v.map((b) => b.h)) }), size = sizeOf(ref); let best: ReturnType<typeof elsewhere> = null, least = Infinity;
  for (const [id, v] of Object.entries(layout)) {
    const part = wholeOf(id); if (!tree.drawn(id) || busy.has(part)) continue; const all = (tree.text(id) ? v.content : v.own).filter((b) => !v.hidden.has(b.t)), on = span(all, a, z); if (!all.length) continue; const path = pathOf(all, frameMs), rank = (n: number, how: "same" | "time" | "size", start = 0, end = 0, boxes = all) => { if (n < least) { least = n; best = { part, boxes, how, start, end }; } };
    const here = at.filter((b) => { const o = boxAt(path, b.t); return o && gap(o, b) <= TOLERANCE_POSITION; }).length / at.length; if (here >= 0.7) { rank(1 - here, "same", 0, 0, on); continue; }
    if (travels) {
      const times = at.flatMap((b) => { const close = all.filter((o) => Math.abs(o.t - b.t) <= FAR).map((o) => ({ g: gap(o, b), dt: o.t - b.t })), low = Math.min(...close.map((c) => c.g)); return low <= 0.02 ? [close.filter((c) => c.g <= low + 0.004).reduce((p, q) => (Math.abs(q.dt) < Math.abs(p.dt) ? q : p)).dt] : []; });
      if (times.length >= 0.8 * at.length && times.some((t) => !inTime(t))) { const k = Math.max(1, Math.floor(times.length / 6)); rank(2 - times.length / at.length, "time", mid(times.slice(0, k)), mid(times.slice(-k)), span(all, a - FAR, z + FAR)); continue; }
    }
    const s = sizeOf(all), odd = Math.max(Math.abs(Math.log((s.w + 0.01) / (size.w + 0.01))), Math.abs(Math.log((s.h + 0.01) / (size.h + 0.01)))), first = on[0]; if (odd < 0.3 && first && on.length * frameMs > 0.5 * (z - a) && on.some((b) => gap(b, first) > TOLERANCE_POSITION)) rank(3 + odd, "size");
  }
  return best;
}
/** The only part of the spec that is outside the frame for most of this time and that nothing else goes by. */
function absent(layout: Layout, tree: SpecTree, busy: ReadonlySet<string>, from: number, to: number): string | null {
  const gone = tree.parts.filter((p) => { if (!tree.drawn(p) || busy.has(p)) return false; const own = Object.entries(layout).filter(([id]) => wholeOf(id) === p); return own.every(([, v]) => { const on = span(v.own, from, to); return (on.length < 2 || (on.at(-1)!.t - on[0]!.t) < 0.3 * (to - from)) && (v.own.at(-1)!.t - v.own[0]!.t) < 0.5 * (to - from); }); }), outer = gone.filter((p) => !tree.holders(p).some((h) => gone.includes(h))); return outer.length === 1 ? outer[0]! : null;
}
/** What the pictures say about the spec's parts: how much of its own place in the page differs from the reference. */
interface Culprit { part: string; /** In place and fully see-through. */ hidden: boolean; /** Stands still while the blamed one moves. */ still: boolean }
function guiltOf(diff: Diff, layout: Layout, tree: SpecTree, frameMs: number) {
  const parts = Object.entries(layout).filter(([id]) => tree.drawn(id)).map(([id, v]) => ({ id, name: wholeOf(id), hidden: v.hidden, all: tree.text(id) ? v.content : v.own, path: pathOf(tree.text(id) ? v.content : v.own, frameMs) }));
  /** Differing pixels in a box, without those in another one, and how much of the box that leaves. */
  const inBox = (i: number, b: Box, minus: readonly Box[], kinds: readonly ("lacks" | "more")[]) => {
    const x0 = Math.max(0, Math.floor(b.x / diff.cw)), x1 = Math.min(diff.cols, Math.ceil((b.x + b.w) / diff.cw)), y0 = Math.max(0, Math.floor(b.y / diff.ch)), y1 = Math.min(diff.rows, Math.ceil((b.y + b.h) / diff.ch)), on = diff.at.get(i); let bad = 0, kept = 0, whole = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const cell = { x: x * diff.cw, y: y * diff.ch, w: diff.cw, h: diff.ch }, share = shared(cell, b) / (diff.cw * diff.ch); whole += share; const cx = cell.x + diff.cw / 2, cy = cell.y + diff.ch / 2; if (minus.some((m) => cx > m.x - diff.cw && cx < m.x + m.w + diff.cw && cy > m.y - diff.ch && cy < m.y + m.h + diff.ch)) continue; kept += share; if (on) bad += (share * Math.max(...kinds.map((k) => on[k][y * diff.cols + x]!))) / diff.pixels; }
    return { bad, kept, whole };
  };
  /** Only frames in which something there differs can tell the parts apart. */
  const wrongIn = (box: Box, from: number, to: number) => { const out: number[] = []; for (let i = Math.ceil(from / frameMs); i <= Math.floor(to / frameMs); i++) if (diff.at.has(i) && inBox(i, box, [], ["lacks", "more"]).bad > 0) out.push(i); return out; };
  const over = (name: string, frames: readonly number[], less: string | null, hidden = false, apart: readonly Box[] = []) => {
    let bad = 0, kept = 0, whole = 0, n = 0; const own = parts.filter((p) => p.name === name), others = less === null ? [] : parts.filter((p) => p.name === less);
    for (const i of frames) { const t = i * frameMs, minus = [...apart, ...others.flatMap((p) => { const b = boxAt(p.path, t); return b ? [b] : []; })]; let on = false; for (const p of own) { const b = boxAt(p.path, t); if (!b || p.hidden.has(b.t) !== hidden) continue; on = true; const r = inBox(i, b, minus, ["lacks", "more"]); bad += r.bad; kept += r.kept; whole += r.whole; } if (on) n++; }
    return { share: bad / (kept || 1), left: kept / (whole || 1), on: n / Math.max(1, frames.length), size: (whole * diff.cw * diff.ch) / Math.max(1, n) };
  };
  const moves = (name: string, from: number, to: number) => parts.some((p) => { if (p.name !== name) return false; const on = span(p.all, from, to), a = on[0]; return !!a && on.some((b) => gap(a, b) > 0.01); });
  const kin = (a: string, b: string) => a === b || tree.holders(a).includes(b) || tree.holders(b).includes(a), names = [...new Set(parts.map((p) => p.name))];
  /** What the render lacks around a place, frame by frame. */
  const lacking = (box: Box, from: number, to: number): BoxSample[] => { const out: BoxSample[] = []; for (let i = Math.ceil(from / frameMs); i <= Math.floor(to / frameMs); i++) { const on = diff.at.get(i); if (!on) continue; const cells: Box[] = []; for (let c = 0; c < on.lacks.length; c++) if (on.lacks[c]! >= diff.pixels / 8) { const x = (c % diff.cols) * diff.cw, y = Math.floor(c / diff.cols) * diff.ch, b = { x, y, w: diff.cw, h: diff.ch }; if (shared(b, box) > 0) cells.push(b); } if (cells.length > 1) out.push({ t: i * frameMs, ...hull(cells) }); } return out; };
  return {
    moves, lacking,
    /** Where the page has it halfway through this time. */
    placed: (name: string, from: number, to: number): Box | null => { const v = parts.filter((p) => p.name === name).flatMap((p) => { const b = boxAt(p.path, (from + to) / 2); return b ? [b] : []; }); return v.length ? hull(v) : null; },
    /** Whether anything at all differs there. */
    differs: (box: Box, from: number, to: number) => wrongIn(box, from, to).length > 0,
    /** The part that moves in the page while it passes this place, the one that fills it most. */
    passing: (box: Box, from: number, to: number): string | null => names.filter((n) => moves(n, from, to)).map((n) => ({ n, on: Math.max(0, ...parts.filter((p) => p.name === n).flatMap((p) => span(p.all, from, to).map((b) => shared(b, box) / area(box)))) })).filter((x) => x.on > 0.2).sort((a, b) => b.on - a.on)[0]?.n ?? null,
    /** Whether parts that do not hold each other lie in one measured shape. */
    joined: (got: readonly BoxSample[]) => got.filter((_, i) => i % Math.max(1, Math.ceil(got.length / 12)) === 0).some((g) => { const inIt = parts.filter((p) => { const b = boxAt(p.path, g.t); return b && !p.hidden.has(b.t) && shared(b, g) > 0.6 * area(b); }); return inIt.some((a) => inIt.some((b) => !kin(a.name, b.name))); }),
    /** Its own place looks as in the reference for all of this time, whatever was measured there. */
    clean: (name: string, box: Box, from: number, to: number) => { const g = over(name, wrongIn(box, from, to), null); return g.on >= 0.6 && g.left >= 0.25 && g.share < GUILTY; },
    /** It looks right wherever that place does not lie over it, and the place is too large to be its edge. */
    cleanBeside: (name: string, place: Box, from: number, to: number) => { const g = over(name, wrongIn(place, from, to), null, false, [place]), sizes = parts.filter((p) => p.name === name).map((p) => { const b = boxAt(p.path, (from + to) / 2); return b ? area(b) : 0; }); return g.on >= 0.6 && g.left >= 0.25 && g.share < GUILTY && area(place) > 0.4 * Math.max(...sizes); },
    /** The part whose own place differs, where the one a fault goes by is clean. */
    culprit: (name: string | null, box: Box, from: number, to: number): Culprit | null => {
      const going = name !== null && moves(name, from - 150, to + 150); const frames = wrongIn(box, from, to); let best: Culprit | null = null, most = GUILTY; if (!frames.length) return null;
      for (const q of names) {
        if (name !== null && kin(q, name)) continue; const seen = over(q, frames, null), shut = over(q, frames, null, true), hidden = shut.on > seen.on, g = hidden ? shut : seen; if (g.on < 0.3 || g.share <= most || g.size < SLIVER * area(box)) continue;
        if (!parts.some((p) => p.name === q && span(p.all, from, to).some((b) => shared(b, box) > 0.2 * Math.min(area(b), area(box))))) continue; const still = !hidden && !moves(q, from - 150, to + 150); if (name === null && still) continue;
        if (name !== null) { const p = over(name, frames, q); if (p.on < 0.6 || p.left < 0.1 || p.share >= CLEAN || p.share * CLEARLY > g.share) continue; }
        // Something that stands still did not cause a move, but it may be what a missing thing uncovers.
        if (still && going) { if (!best) best = { part: q, hidden, still }; continue; } most = g.share; best = { part: q, hidden, still: false };
      }
      return best;
    },
  };
}
/** Several parts that touch are measured as one shape, which can only go by one of them. The pictures tell which of them is wrong. */
function blame(f: Fault, guilt: ReturnType<typeof guiltOf>, areas: readonly ScoreArea[], layout: Layout, tree: SpecTree, frameMs: number, /** Whether the spec's own writing fills a place. */ filled: (at: readonly BoxSample[]) => boolean): Fault {
  const unshown = (part: string, last: Box): Fault => ({ ...f, part, pieces: 1, of: 1, blamed: true, kind: "missing", got: [], text: () => `missing from the picture. The reference shows it from ${ms(f.from)} to ${ms(f.to)} ms, ${where(last)}. The spec has this part there, so check its opacity, its colour and what lies over it.` });
  if (f.part === null || PICTURE.has(f.kind) && f.kind !== "missing" || !f.ref.length) return f; const way = f.box, other = guilt.culprit(f.part, way, f.from, f.to);
  if (other && !other.still) return other.hidden ? unshown(other.part, f.ref.at(-1)!) : { ...f, part: other.part, pieces: 1, of: 1, blamed: true };
  // Still, and found a fixed way beside where the reference has it: then that is what is wrong.
  if (other) { const b = guilt.placed(other.part, f.from, f.to), holds = (a: Box, x: Box) => shared(a, x) > 0.8 * area(a), went = b && areas.find((x) => x.dx !== undefined && !inPlace(Math.max(Math.abs(x.dx), Math.abs(x.dy!))) && meets(f, { from: x.fromMs, to: x.toMs }) && holds(b, x.box) && holds({ ...b, x: b.x - x.dx, y: b.y - x.dy! }, x.box)); if (went) { const { dx = 0, dy = 0, fromMs: from, toMs: to } = went, at = { ...b, x: b.x - dx, y: b.y - dy }; return { ...f, part: other.part, pieces: 1, of: 1, blamed: true, kind: "place", start: dx, end: dy, from, to, box: hull([b, at]), ref: [{ t: from, ...at }, { t: to, ...at }], got: [{ t: from, ...b }, { t: to, ...b }], text: (many) => `${many ? "are" : "is"} ${asideText(dx, dy)} from ${ms(from)} to ${ms(to)} ms.` }; } }
  // A part that stands still in the page has no times of its own: what moves there is another one.
  if (!other && f.kind === "time" && !guilt.differs(way, f.from, f.to) && !guilt.moves(f.part, f.from - 600, f.to + 600)) { const by = guilt.passing(way, f.from, f.to); return by ? { ...f, part: by, pieces: 1, of: 1 } : f; }
  if (!guilt.joined(f.got) || !other && !guilt.clean(f.part, way, f.from, f.to)) return f;
  // It is right and nothing else in the spec is wrong there. What stays wrong once it stands still is something the spec does not have.
  const lacks = guilt.lacking(way, f.from, f.to), end = lacks.at(-1); if (!end || f.kind === "missing" || (tree.text(f.part) && filled(lacks)) || guilt.moves(f.part, end.t - 300, end.t)) return other ? f : { ...f, size: f.size * 0.1 };
  const box = hull(lacks), from = lacks[0]!.t, shut = unseen(layout, tree, lacks, box, new Set()); if (shut) return { ...unshown(shut, box), start: 0, end: 0, from, to: end.t + frameMs, box, ref: lacks }; return { ...f, part: null, pieces: 1, of: 1, kind: "missing", start: 0, end: 0, from, to: end.t + frameMs, box, ref: lacks, got: [], fixed: notThere({ from, to: end.t, box }) };
}
/** The page has it where the reference does all the way, so what was measured in another place is only another look, as a colour that is close to the ground. */
function asLook(f: Fault, all: readonly Fault[], layout: Layout, tree: SpecTree, frameMs: number): Fault {
  if (f.kind !== "place" || f.part === null || f.blamed) return f; const own = Object.keys(layout).filter((p) => tree.drawn(p) && wholeOf(p) === f.part && !layout[p]!.hidden.size), at = span(f.ref, f.from, f.to); if (at.length < 4) return f;
  const there = own.some((p) => { const path = pathOf(tree.text(p) ? layout[p]!.content : layout[p]!.own, frameMs); return at.filter((b) => { const o = boxAt(path, b.t); return o && gap(o, b) <= TOLERANCE_POSITION; }).length >= 0.9 * at.length; }); if (!there) return f;
  const by = all.find((o) => o.part !== null && o.part !== f.part && TIMED.has(o.kind) && o.size > f.size && meets(o, f) && shared(o.box, f.box) > 0);
  if (by) return { ...f, size: f.size * 0.01, text: (many) => `${many ? "were" : "was"} measured as one shape with ${by.part}, which is off. The spec has ${many ? "them" : "it"} in the right place, so look again once ${by.part} is right.` };
  return { ...f, kind: "look", start: 0, end: 0, text: (many) => `${many ? "look" : "looks"} different from the reference from ${ms(f.from)} to ${ms(f.to)} ms, ${where(hull(f.ref))}, where the spec has ${many ? "them" : "it"} in the right place. Check colour, font, size and content.` };
}
/** When and how much two paths differ, as area times ms of what only one of them covers. */
function differing(ref: readonly BoxSample[], got: readonly BoxSample[], frameMs: number, least = 0.012): { from: number; to: number; size: number } {
  const a: Path = pathOf(ref, frameMs), b: Path = pathOf(got, frameMs), ts = [...new Set([...ref, ...got].map((x) => x.t))].sort((x, y) => x - y); let size = 0, from = Infinity, to = -Infinity;
  for (const t of ts) { const p = ref.length ? boxAt(a, t) : null, q = got.length ? boxAt(b, t) : null, d = p && q ? area(p) + area(q) - 2 * shared(p, q) : area((p ?? q)!); size += d; if (!p || !q || gap(p, q) > least) { from = Math.min(from, t); to = Math.max(to, t); } }
  if (to < from) { from = ts[0] ?? 0; to = ts.at(-1) ?? 0; } return { from, to, size: (size * frameMs * ts.length) / Math.max(1, ts.length) };
}

/** The spec's part a difference lies on: the one whose way it fills, else the smallest one there. */
function ownerOf(x: ScoreArea, reference: SummaryInput["reference"], captured: SummaryInput["captured"], names: ReadonlyMap<string, string | null>, layout: Layout, tree: SpecTree, frameMs: number): string | null {
  const ways = new Map<string, BoxSample[]>(), add = (n: string | null, v: readonly BoxSample[]) => { if (n === null) return; const on = span(v, x.fromMs - frameMs, x.toMs + frameMs); if (on.length) ways.set(n, [...(ways.get(n) ?? []), ...on]); }, laid: { n: string; v: BoxSample[] }[] = [];
  for (const [key, v] of Object.entries(reference)) { add(names.get(key) ?? null, v); add(names.get(key) ?? null, captured[key] ?? []); } for (const [id, v] of Object.entries(layout)) if (tree.drawn(id)) { const on = span((tree.text(id) ? v.content : v.own).filter((b) => x.kind === "missing" || !v.hidden.has(b.t)), x.fromMs - frameMs, x.toMs + frameMs); if (on.length) laid.push({ n: wholeOf(id), v: on }); }
  const [cx, cy] = middle(x.box), all = [...[...ways].map(([n, v]) => ({ n, v })), ...laid].map(({ n, v }) => { const h = hull(v), both = shared(h, x.box); return { n, size: area(h), like: both / (area(h) + area(x.box) - both || 1e-9), holds: v.some((b) => cx >= b.x - 0.01 && cx <= b.x + b.w + 0.01 && cy >= b.y - 0.01 && cy <= b.y + b.h + 0.01) }; }), best = all.sort((a, b) => b.like - a.like)[0];
  if (best && best.like > 0.5) return best.n; return all.filter((a) => a.holds).sort((a, b) => a.size - b.size)[0]?.n ?? null;
}

/** Many rows, one cause: the pieces of a part, the members of a group and all that a moving part carries are told together. */
function causes(found: readonly Fault[], pairs: readonly SummaryPair[], tree: SpecTree, layout: Layout, frameMs: number): { faults: Fault[]; left: number } {
  const near = (a: number, b: number, most = ALIKE) => Math.abs(a - b) <= most, same = (a: Fault, b: Fault) => a.kind === b.kind && meets(a, b, 300) && (a.kind === "place" ? near(a.start, b.start, 0.02) && near(a.end, b.end, 0.02) : a.kind !== "time" || (near(a.start, b.start) && near(a.end, b.end)));
  const join = (v: readonly Fault[], part: string | null, more: Partial<Fault> = {}): Fault => { const top = v.reduce((a, b) => (b.size > a.size ? b : a)); return { ...top, part, pieces: v.reduce((n, f) => n + f.pieces, 0), of: Math.max(top.of, v.reduce((n, f) => n + f.pieces, 0)), from: Math.min(...v.map((f) => f.from)), to: Math.max(...v.map((f) => f.to)), size: v.reduce((n, f) => n + f.size, 0), box: hull(v.map((f) => f.box)), with: [...new Set(v.flatMap((f) => f.with))], behind: [...new Set(v.flatMap((f) => f.behind))], ref: v.flatMap((f) => f.ref), got: v.flatMap((f) => f.got), ...more }; };
  /** Pieces of one line, or members of one group, that are each off by another time: what is wrong is the time between them. */
  const spreadOut = (v: readonly Fault[]): Partial<Fault> | null => {
    const t = v.filter((f) => f.kind === "time"); if (t.length < 2 || t.some((f) => f.blamed)) return null; const lo = Math.min(...t.map((f) => f.start)), hi = Math.max(...t.map((f) => f.start)); if (hi - lo <= 2 * ALIKE) return null;
    return { kind: "time", start: lo, end: hi, text: (many) => `the time between the pieces is wrong. Against the reference ${many ? "they are" : "it is"} between ${lo < 0 ? off(lo) : `${ms(lo)} ms late`} and ${hi > 0 ? off(hi) : `${ms(-hi)} ms early`}, from ${ms(Math.min(...t.map((f) => f.from)))} to ${ms(Math.max(...t.map((f) => f.to)))} ms. Set the stagger so that they follow each other as they do there.` };
  };
  const merge = (all: readonly Fault[], group: (f: Fault) => string | null): Fault[] => {
    const out: Fault[] = [], sets = new Map<string, Fault[]>(); for (const f of all) { const k = group(f); if (k === null) out.push(f); else sets.set(k, [...(sets.get(k) ?? []), f]); }
    for (const [name, v] of sets) {
      if (v.length === 1) { out.push(v[0]!); continue; } const only = new Set(v.map((f) => f.part)), called = only.size === 1 ? v[0]!.part : name, others = only.size === 1 ? [] : [...only].filter((p): p is string => p !== null && p !== called), spread = spreadOut(v), rest = spread ? v.filter((f) => f.kind !== "time") : v; if (spread) out.push(join(v.filter((f) => f.kind === "time"), called, { ...spread, with: others }));
      const sorted: Fault[][] = []; for (const f of [...rest].sort((a, b) => b.size - a.size)) { const s = sorted.find((g) => same(g[0]!, f)); if (s) s.push(f); else sorted.push([f]); }
      for (const s of sorted) { const who = [...new Set(s.map((f) => f.part))]; out.push(s.length === 1 ? s[0]! : join(s, who.length === 1 ? who[0]! : called, { with: who.length === 1 ? [] : who.filter((p): p is string => p !== null && p !== called) })); }
    }
    return out;
  };
  const cause = causeOf(layout, tree, frameMs), settle = (v: readonly Fault[], by: (f: Fault, m: Fault) => boolean): Fault[] => {
    const roots = new Map(v.map((f) => [f, f.firm ? [] : v.filter((m) => m !== f && (m.part === null || m.part !== f.part) && by(f, m))])), gone = new Set<Fault>();
    for (const f of [...v].sort((a, b) => a.size - b.size)) { const m = roots.get(f)!.filter((x) => !gone.has(x)).sort((a, b) => b.size - a.size)[0]; if (!m) continue; gone.add(f); m.size += f.size; if (m.part === null && m.kind === "missing" && !TIMED.has(f.kind) && area(f.box) > 1.3 * area(m.box)) { m.box = hull([m.box, f.box]); m.from = Math.min(m.from, f.from); m.to = Math.max(m.to, f.to); m.fixed = notThere(m); } m.behind = [...new Set([...m.behind, ...(f.part === null ? [] : [f.part]), ...f.with, ...f.behind])]; }
    return v.filter((f) => !gone.has(f)).map((f) => ({ ...f, behind: f.behind.filter((p) => p !== f.part && !f.with.includes(p)) }));
  };
  // What the page hides because it hides what holds it goes by that one.
  const shut = (p: string, f: Fault) => { const v = layout[p]; return !!v && v.hidden.size > 0 && v.own.filter((b) => b.t >= f.from && b.t <= f.to && v.hidden.has(b.t)).length > 0.8 * v.own.filter((b) => b.t >= f.from && b.t <= f.to).length; };
  const outer = found.map((f) => { if (f.kind !== "missing" || f.part === null || !shut(f.part, f)) return f; const h = tree.holders(f.part).filter((p) => shut(p, f)).at(-1); return h ? { ...f, firm: true, part: h, with: [f.part] } : { ...f, firm: true }; });
  let all = merge(settle(outer, cause.joined), (f) => f.part), left = 0;
  // One fault of a part at a time: what is left of a smaller one shows once the larger is right.
  const lead = new Map<string, Fault>(); for (const f of all) if (f.part !== null && TIMED.has(f.kind) && f.size > (lead.get(f.part)?.size ?? -1)) lead.set(f.part, f);
  all = all.filter((f) => { const stay = f.part === null || !TIMED.has(f.kind) || lead.get(f.part) === f || !meets(f, lead.get(f.part)!, 150); if (!stay) left++; return stay; });
  all = merge(all, (f) => (f.part === null || PICTURE.has(f.kind) ? null : tree.group(f.part)));

  // What carries several parts with the same fault is what has to be changed.
  const named = [...new Set(pairs.flatMap((p) => (p.part === null ? [] : [wholeOf(p.part)])))], inside = (p: string, h: string) => p === h || tree.holders(p).includes(h);
  for (let again = true; again;) {
    again = false;
    for (const f of [...all].sort((a, b) => b.size - a.size)) {
      if (f.part === null) continue; const ways = tree.moves(f.part) || f.part === tree.group(f.part);
      for (const h of tree.holders(f.part)) {
        if (!tree.moves(h) && !PICTURE.has(f.kind)) continue; const own = ways && !cause.rides(f, h), carried = all.filter((g) => g !== f && g.part !== null && inside(g.part, h) && (same(f, g) || (TIMED.has(f.kind) && TIMED.has(g.kind) && meets(f, g)))), hit = new Set([f, ...carried].map((g) => g.part)), clean = named.filter((n) => inside(n, h) && !hit.has(n));
        if (own && !carried.length) continue; if (PICTURE.has(f.kind) && !carried.length) continue; if (clean.length && (own || PICTURE.has(f.kind))) continue;
        const v = [f, ...carried]; all = all.filter((g) => !v.includes(g)); all.push({ ...join(v, h), text: f.text, kind: f.kind, start: f.start, end: f.end, pieces: 1, of: 1, with: [...new Set(v.flatMap((g) => [g.part!, ...g.with]))].filter((p) => p !== h) }); again = true; break;
      }
      if (again) break;
    }
  }
  // The same fault at the same time in parts that have nothing else in common is one line too.
  const out: Fault[] = []; for (const f of settle(all, cause.follows).sort((a, b) => b.size - a.size)) {
    const twin = f.part !== null && f.kind === "time" ? out.find((g) => g.part !== null && same(g, f)) : undefined; if (twin) { twin.size += f.size; twin.with = [...new Set([...twin.with, f.part!, ...f.with])]; continue; }
    out.push({ ...f });
  }
  return { faults: out.sort((a, b) => b.size - a.size), left };
}

/** Which fault is only what another one looks like elsewhere. The page's own layout tells: a part that lies still in it did not move by itself. */
function causeOf(layout: Layout, tree: SpecTree, frameMs: number) {
  const EDGE = 150, own = (part: string) => Object.entries(layout).filter(([id]) => id === part || wholeOf(id) === part).map(([, v]) => v.own), holders = (part: string) => tree.holders(part);
  const goesIn = (v: readonly BoxSample[], from: number, to: number) => { const on = span(v, from, to), a = on[0]; return !!a && on.some((b) => gap(a, b) > 0.01); };
  const moving = (part: string, from: number, to: number) => own(part).some((v) => goesIn(v, from, to));
  /** The times at which it moves in the page, around those of the fault. */
  const run = (part: string, from: number, to: number): [number, number] | null => { let a = Infinity, z = -Infinity; for (const v of own(part)) for (let i = 1; i < v.length; i++) if (v[i]!.t >= from - 600 && v[i]!.t <= to + 600 && gap(v[i - 1]!, v[i]!) > 0.002) { a = Math.min(a, v[i - 1]!.t); z = Math.max(z, v[i]!.t); } return z < a ? null : [a, z]; };
  const clip = (b: Box): Box => { const x = Math.max(0, b.x), y = Math.max(0, b.y); return { x, y, w: Math.max(0, Math.min(1, b.x + b.w) - x), h: Math.max(0, Math.min(1, b.y + b.h) - y) }; }, at = (v: readonly BoxSample[], t: number) => boxAt(pathOf([...v].sort((a, b) => a.t - b.t), frameMs), t);
  /** Where a fault can change the picture, and when. */
  const reach = (m: Fault): { from: number; to: number; box(from: number, to: number): Box | null } => {
    const slack = EDGE + (m.kind === "time" ? Math.max(Math.abs(m.start), Math.abs(m.end)) : 0), known = m.part !== null && layout[m.part] ? [m.part, ...holders(m.part).filter((h) => tree.moves(h))] : [], runs = TIMED.has(m.kind) ? known.flatMap((p) => { const r = run(p, m.from, m.to); return r ? [r] : []; }) : [];
    const from = Math.min(m.from, ...runs.map((r) => r[0])) - slack, to = Math.max(m.to, ...runs.map((r) => r[1])) + slack, seen = [...m.ref, ...m.got], paths = known.flatMap((p) => own(p));
    return { from, to, box: (a, z) => { const near = [...span(seen, a - slack, z + slack), ...paths.flatMap((v) => span(v, a - slack, z + slack))].flatMap((b) => (m.kind === "place" ? [b, { ...b, x: b.x - m.start, y: b.y - m.end }] : [b])); return near.length ? clip(hull(near.map(clip))) : null; } };
  };
  return {
    /** Measured as one shape with something that is missing, too many or elsewhere: with it, it would be right. */
    joined: (f: Fault, m: Fault): boolean => {
      if (!(m.kind === "missing" || m.kind === "extra" || m.kind === "place") || !f.ref.length || !f.got.length || PICTURE.has(f.kind)) return false;
      const stays = m.part !== null && !!layout[m.part] && !tree.moves(m.part), hold = (v: readonly BoxSample[], t: number) => at(v, t) ?? (stays && v.length ? v.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a)) : null);
      const on = f.ref.filter((b) => b.t >= f.from && b.t <= f.to), every = Math.max(1, Math.ceil(on.length / 24)); let n = 0, ok = 0; for (const r of on.filter((_, i) => i % every === 0)) { const g = at(f.got, r.t); if (!g || gap(g, r) <= TOLERANCE_POSITION) continue; n++; const a = hold(m.ref, r.t), b = hold(m.got, r.t); if ((a && gap(hull([g, a]), r) <= TOLERANCE_POSITION) || (b && gap(hull([r, b]), g) <= TOLERANCE_POSITION)) ok++; }
      return n > 0 && ok >= 0.7 * n;
    },
    /** Moved by what holds it while it lies still in it. */
    rides: (f: Fault, h: string): boolean => {
      const a = own(f.part!)[0], b = own(h)[0]; if (!a || !b || f.kind === "still" || !goesIn(b, f.from - EDGE, f.to + EDGE)) return false; const held = pathOf(b, frameMs), on = span(a, f.from - EDGE, f.to + EDGE).flatMap((s) => { const o = boxAt(held, s.t); return o ? [[s, o] as const] : []; });
      // The page cuts boxes off at the frame's edge, so only the sides that are in it can tell.
      const steady = (side: (b: Box) => number) => { const v = on.flatMap(([s, o]) => ([side(s), side(o)].every((n) => n > 0.002 && n < 0.998) ? [side(s) - side(o)] : [])); return v.length < 2 ? null : Math.max(...v) - Math.min(...v) < 0.015; };
      const x = [steady((b) => b.x), steady((b) => b.x + b.w)], y = [steady((b) => b.y), steady((b) => b.y + b.h)]; return [...x, ...y].includes(true) && ![...x, ...y].includes(false);
    },
    /** It lies still in the page, or is carried, and the other one passes over it, uncovers it or takes it along. */
    follows: (f: Fault, m: Fault): boolean => {
      if (m.kind === "gone" || m.kind === "more" || (m.part !== null && f.part !== null && holders(m.part).includes(f.part) && PICTURE.has(m.kind))) return false;
      const root = PICTURE.has(m.kind) || m.kind === "place" || (m.part !== null && [m.part, ...holders(m.part)].some((p) => moving(p, m.from - 600, m.to + 600))); if (!root) return false;
      // What it carries, or what can no longer be told from it.
      if (f.part !== null && m.part !== null && holders(f.part).includes(m.part)) return (TIMED.has(m.kind) ? PICTURE.has(f.kind) && f.kind !== "colour" && f.from >= Math.min(m.from, reach(m).from) : (m.kind === "colour" || m.kind === "look") && f.kind !== "colour" && f.kind !== "look" && meets(f, m));
      // Pieces of one thing that the spec does not have, and what the reference shows instead of a part that lies still.
      const within = f.to - f.from <= 0 || Math.min(f.to, m.to) - Math.max(f.from, m.from) >= 0.6 * Math.min(f.to - f.from, m.to - m.from);
      if (m.part === null && m.kind === "missing" && within && f.kind !== "colour") { if (f.part === null && f.size <= m.size && shared(f.box, m.box) > 0.8 * area(f.box)) return true; if (f.part !== null && (f.kind === "look" || f.kind === "missing" || f.kind === "extra") && !moving(f.part, f.from, f.to) && shared(f.box, m.box) > 0.8 * area(m.box)) return true; }
      if (f.part === null && f.kind === "missing" && !TIMED.has(m.kind)) return false;
      if (f.kind === "colour" || (f.part !== null && moving(f.part, f.from, f.to))) return false; if (f.part === null && !PICTURE.has(f.kind)) return false; if (m.part === null && f.part === null) return false;
      const r = reach(m), both = Math.min(f.to, r.to) - Math.max(f.from, r.from); if (both < 0.6 * Math.max(frameMs, f.to - f.from) && !(both >= 0 && f.to - f.from < frameMs)) return false;
      const box = r.box(Math.max(f.from, r.from), Math.min(f.to, r.to)); return !!box && shared(box, f.box) > (PICTURE.has(f.kind) ? 0.5 : 0.1) * area(f.box);
    },
  };
}
