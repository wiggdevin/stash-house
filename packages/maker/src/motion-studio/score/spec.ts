import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MotionStudioSpec } from "@stash/schema";
import { exportMp4, frameTimes, mp4Fps, type CaptureOptions, type PageSource } from "../frames";
import { lanesFor } from "../frames/boxes";
import { PAGE_ORIGIN, withMotionPages } from "../frames/page";
import { colorOf, motionAssets } from "../compile";
import type { MotionAssetFiles } from "../export";
import { motionFonts } from "../fonts";
import { readMotionMarkup, type MotionMarkup } from "../markup";
import { measureVideo } from "../measure";
import { oneDeadline, type DecodeOptions } from "../measure/decode";
import type { Measurement } from "../measure/types";
import { motionPage } from "../page";
import { together } from "../together";
import { validateMotionSpec } from "../validate";
import { boxAt, pathOf } from "./boxes";
import { partKey, type BoxLimits, type BoxSample, type Reused, type ScorePart } from "./manifest";
import { matchParts } from "./match";
import { isWriting, namer, nearestPart, treeOf, wholeOf, type Layout, type Named } from "./names";
import { FAR, TOGETHER } from "./pair";
import { readParts, scorePlan, type LeftOut, type ScorePlan } from "./plan";
import type { Diff } from "./residual";
import { uncheckedOf } from "./unchecked";
import { keepApart, scoreRun, type ScoreResult } from "./run";
import { summarize, type ScoreSummary } from "./summary";

export interface PartPair {
  /** Measured part of the reference, and the shot it is in. */
  measured: string; shot: string;
  /** What the render was measured to have there. Several with " + " between them when the two videos were cut into pieces differently. Null when nothing in the render follows it. */
  render: string | null;
  /** The spec's own part behind it, or null when none can be told. One part often is several measured ones, as a stretched line is its letters. */
  part: string | null;
  /** What the rows call it: the spec's part, with the number of the piece when there are several. */
  name: string;
  /** Mean distance between the two paths, as a share of the frame. Tells how sure the pairing is, never whether the part is right. */
  distance: number;
  /** Other parts of the spec that lie there just as well, so the name is a guess between them. */
  also: string[];
  /** Why the two may not stand for the same thing. Then only a difference in the picture makes it a miss. */
  doubt?: string;
}
export interface SpecScore {
  summary: ScoreSummary;
  /** Rows and areas name the spec's own parts. A measured part that has none keeps its measured id, with "(measured)" after it. */
  score: ScoreResult;
  pairs: PartPair[];
  leftOut: LeftOut[];
  footage: ScorePlan["footage"];
  /** Where the time went. The layout of the page is read while the video is rendered. */
  seconds: { total: number; render: number; layout: number; measure: number; compare: number };
}
export interface ScoreSpecInput {
  /** Absolute path of the reference video, and what `measureVideo` gave for that same file. */
  reference: string; measurement: Measurement;
  spec: MotionStudioSpec;
  /** The spec's files by asset key; see `motionAssets` and `motionFonts`. */
  files?: MotionAssetFiles;
  /** Keeps the scored MP4 here. Absolute. */
  out?: string;
}
export type ScoreSpecOptions = DecodeOptions & Omit<CaptureOptions, "signal" | "timeoutMs">;

/** The page of a spec with its files beside it, as the capture tool opens it. */
export function specPage(spec: MotionStudioSpec, files: MotionAssetFiles = {}): PageSource {
  const urls: Record<string, string> = {}, served: NonNullable<PageSource["files"]> = {};
  // The fonts a piece carries come on top of its media. Left out, its writing would be drawn, and scored, in a fallback font.
  [...motionAssets(spec), ...motionFonts(spec)].forEach((need, i) => {
    const file = Object.hasOwn(files, need.key) ? files[need.key] : undefined; if (!file) throw new Error(`the file for ${need.key} (${need.label}) was not given`);
    urls[need.key] = `${PAGE_ORIGIN}/asset-${i}`; served[`asset-${i}`] = { bytes: file.bytes, type: file.mime };
  });
  return { html: motionPage(spec, urls, { mediaOrigins: [PAGE_ORIGIN] }), files: served, ground: colorOf(spec, spec.background) };
}
export const checked = (input: MotionStudioSpec): MotionStudioSpec => { const v = validateMotionSpec(input); if (!v.ok) throw new Error(`the spec is not valid: ${v.errors[0]?.message ?? "unknown reason"}`); return v.spec; };

/**
 * Scores a spec against a reference with no manifest: renders the spec, measures that video exactly as the reference was
 * measured, and compares the two measurements and the two pictures. The page itself is only asked which of its parts lies
 * where, so that corrections speak the maker's names.
 */
export async function scoreSpec({ reference, measurement, spec: given, files, out }: ScoreSpecInput, options: ScoreSpecOptions = {}): Promise<SpecScore> {
  const began = performance.now(), spec = checked(given), page = specPage(spec, files);
  const base = oneDeadline(options), left = (signal: AbortSignal) => ({ ...base, signal, timeoutMs: Math.max(1, base.until - Date.now()) });
  const fps = mp4Fps(1000 / measurement.source.frameMs, spec.durationMs), size = { width: spec.width, height: spec.height }, dir = out ? await keepApart(reference, out) : await mkdtemp(join(tmpdir(), "motion-score-")), video = out ?? join(dir!, "render.mp4");
  const since = (t: number) => +((performance.now() - t) / 1000).toFixed(1);
  try {
    let render = 0, laid = 0; const [made, layout] = await together(options.signal, (signal) => [
      exportMp4(page, { ...size, fps, out: video }, left(signal)).then(() => { render = since(began); return measureVideo(video, { ...base, signal }); }),
      readLayout(page, size, fps, left(signal)).then((v) => { laid = since(began); return v; }),
    ]), measured = since(began), at = performance.now();
    const r = await compareRender({ reference, measurement, spec, video, made, layout }, { ...base, signal: options.signal });
    return { ...r, seconds: { total: since(began), render, layout: laid, measure: +(measured - render).toFixed(1), compare: since(at) } };
  } finally { if (dir) await rm(dir, { recursive: true, force: true }); }
}

export interface CompareInput { reference: string; measurement: Measurement; spec: MotionStudioSpec; video: string; made: Measurement; layout: Layout }
/** The two videos against each other, once both are measured. */
export async function compareRender({ reference, measurement, spec, video, made, layout }: CompareInput, opts: DecodeOptions & { until: number }): Promise<Omit<SpecScore, "seconds">> {
  const plan = scorePlan(measurement), { markup } = readMotionMarkup(spec.html), tree = treeOf(spec, markup), frameMs = measurement.source.frameMs, { matches, extra } = matchParts(plan, readParts(made), frameMs), nameOf = namer(layout, tree, frameMs);
  // What is seen in the render and is no part by itself goes by the part it lies on.
  const onto = (n: Named): Named => (n.part === null && n.on !== null ? { ...n, part: n.on } : n), known = new Map(plan.manifest.parts.map((p) => [partKey(p), p])), named = matches.map((m) => ({ m, n: m.got.length ? onto(nameOf(m.got, m.kind)) : nameOf(plan.boxes.reference[m.key]!, known.get(m.key)?.kind, true) }));
  // What is somewhere else altogether, or nowhere, goes by the part whose place is nearest and that nothing else goes by.
  const used = new Set(named.flatMap(({ n }) => (n.part ? [n.part, wholeOf(n.part)] : []))); for (const x of named) if (!x.n.part && !x.m.got.length) { const near = nearestPart(layout, tree.parts.filter((p) => !used.has(p) && tree.drawn(p)), plan.boxes.reference[x.m.key]!, frameMs, FAR); if (near) { x.n = { ...x.n, part: near }; used.add(near); } }
  const names = pieceNames(named.map(({ m, n }) => ({ key: m.key, part: n.part, at: plan.boxes.reference[m.key]! }))), doubt: Record<string, string> = {}, captured: Record<string, BoxSample[]> = {}, limits: Record<string, BoxLimits> = {}, boxes: Record<string, BoxSample[]> = {};
  const renamed = (p: ScorePart): ScorePart => { if (p.kind === "footage") return p; const [id, ...rest] = p.name.split(": "), name = names.get(partKey({ ...p, name: id! })); return name === undefined ? p : { ...p, name: [name, ...rest].join(": ") }; };
  for (const m of matches) { const key = partKey(renamed(known.get(m.key)!)); boxes[key] = plan.boxes.reference[m.key]!; captured[key] = m.got; limits[key] = m.limits; if (m.doubt) doubt[key] = m.doubt; }
  // The measuring takes a line of big letters, or two that touch, for a shape or a picture now and then. The spec knows where it has writing.
  const texts = Object.entries(layout).filter(([id]) => tree.text(id)).map(([, v]) => pathOf(v.content, frameMs)), written = (v: readonly BoxSample[]) => v.reduce((n, b) => n + Math.min(1, texts.reduce((k, t) => { const o = boxAt(t, b.t); return o ? k + (Math.max(0, Math.min(o.x + o.w, b.x + b.w) - Math.max(o.x, b.x)) * Math.max(0, Math.min(o.y + o.h, b.y + b.h) - Math.max(o.y, b.y))) / (b.w * b.h || 1) : k; }, 0)), 0) > 0.6 * v.length;
  const lettering = new Map(named.flatMap(({ m, n }) => ((n.part === null ? isWriting(known.get(m.key)!.kind) : tree.text(n.part)) || written(plan.boxes.reference[m.key]!) ? [[partKey(renamed(known.get(m.key)!)), n.part !== null] as const] : [])));
  const film = Object.fromEntries(plan.manifest.parts.flatMap((p) => { const key = partKey(p), v = p.kind === "footage" && plan.boxes.reference[key]; return v ? [[key, v]] : []; }));
  const reused = reusedVideo(spec, markup, layout, frameMs);
  let diff: Diff = { cols: 0, rows: 0, cw: 1, ch: 1, pixels: 1, frameMs, at: new Map() }, score = await scoreRun({ reference, render: video, manifest: { ...plan.manifest, parts: plan.manifest.parts.map(renamed) }, boxes: { reference: { ...film, ...boxes }, limits }, gaps: plan.gaps, reused }, captured, opts, doubt, (d) => { diff = d; }, lettering);
  // The reference's own video, played back, matches itself. It cannot be what a pass rests on, unless that place was footage to begin with.
  const proofless = reused.filter((r) => !plan.footage.some((f) => [r.startMs, r.endMs].every((t) => { const b = f.boxes ? boxAt(pathOf(f.boxes, frameMs), Math.min(Math.max(t, f.startMs), f.boxes.at(-1)!.t)) : f.box; return b && b.x <= r.roi[0] + 0.01 && b.y <= r.roi[1] + 0.01 && b.x + b.w >= r.roi[2] - 0.01 && b.y + b.h >= r.roi[3] - 0.01; }) && f.startMs <= r.startMs + 67 && f.endMs >= r.endMs - 67));
  if (score.pass && proofless.length) score = { ...score, pass: false, verdict: "not_fully_measured", instructions: [...score.instructions, "Part of the frame plays the reference's own video, which proves nothing. Rebuild that part, or fill it with other footage."] };
  const over = (id: string) => plan.manifest.shots?.some((s) => s.id === id && proofless.some((r) => r.startMs < s.endMs && r.endMs >= s.startMs));
  score = { ...score, shots: score.shots.map((s) => (s.pass && over(s.id) ? { ...s, pass: false, verdict: "not_fully_measured" } : s)) };
  const pairs = named.map(({ m, n }): PartPair => { const [shot, ...id] = m.key.split("/"); return { measured: id.join("/"), shot: shot!, render: m.ids.length ? m.ids.join(TOGETHER) : null, part: n.part, name: names.get(m.key)!, distance: +m.cost.toFixed(4), also: n.also, ...(m.doubt ? { doubt: m.doubt } : {}) }; });
  const replayed = [...new Set(proofless.map((r) => r.part))].map((part) => { const own = proofless.filter((r) => r.part === part); return { part, startMs: Math.min(...own.map((r) => r.startMs)), endMs: Math.max(...own.map((r) => r.endMs)) }; });
  const spare = extra.map((x) => ({ part: nameOf(x.boxes, x.kind).part, boxes: x.boxes }));
  return { summary: summarize({ score, plan, pairs: named.map(({ m, n }, i) => ({ ...pairs[i]!, key: partKey(renamed(known.get(m.key)!)), on: n.on })), captured, reference: boxes, limits, spare, layout, tree, frameMs, diff, replayed, unchecked: uncheckedOf(spec, markup, tree, score.rows) }), score, pairs, leftOut: plan.leftOut, footage: plan.footage };
}
/** Row names have to differ, so the pieces of one part are numbered from left to right. */
function pieceNames(all: { key: string; part: string | null; at: readonly BoxSample[] }[]): Map<string, string> {
  const out = new Map<string, string>(), groups = new Map<string, typeof all>(); for (const x of all) { const [shot, ...id] = x.key.split("/"), k = x.part === null ? "" : `${shot}/${x.part}`; if (x.part === null) out.set(x.key, `${id.join("/")} (measured)`); else groups.set(k, [...(groups.get(k) ?? []), x]); }
  for (const g of groups.values()) { const mid = (v: readonly BoxSample[]) => { const b = v.at(-1)!; return b.x + b.w / 2; }; g.sort((a, b) => mid(a.at) - mid(b.at)).forEach((x, i) => out.set(x.key, g.length > 1 ? `${x.part!}, piece ${i + 1} of ${g.length}` : x.part!)); }
  return out;
}

/** Every part's place in every frame of the page. */
export async function readLayout(page: PageSource, size: { width: number; height: number }, fps: number, opts: CaptureOptions): Promise<Layout> {
  return withMotionPages(page, size, lanesFor(Infinity), opts, async (pages) => {
    const times = frameTimes(pages[0]!.durationMs, fps), each = Math.ceil(times.length / pages.length), out: Layout = {};
    const read = await Promise.all(pages.map(async (m, i) => { const seen: { t: number; rects: Awaited<ReturnType<typeof m.rects>> }[] = []; for (const t of times.slice(i * each, (i + 1) * each)) { await m.seek(t); seen.push({ t, rects: await m.rects() }); } return seen; }));
    for (const { t, rects } of read.flat()) for (const [id, r] of Object.entries(rects)) for (const kind of ["own", "content"] as const) { const [x, y, w, h] = r[kind], a = Math.max(0, x), b = Math.max(0, y), box = { t, x: a / size.width, y: b / size.height, w: (Math.min(size.width, x + w) - a) / size.width, h: (Math.min(size.height, y + h) - b) / size.height }; if (box.w <= 0 || box.h <= 0) continue; const l = (out[id] ??= { own: [], content: [], hidden: new Set() }); l[kind].push(box); if (!r.shown) l.hidden.add(t); }
    return out;
  });
}

/** Where and when the page plays video that was cut from the reference. */
function reusedVideo(spec: MotionStudioSpec, markup: MotionMarkup, layout: Layout, frameMs: number): (Reused & { part: string })[] {
  const slots = new Set(spec.slots.filter((s) => s.kind === "video" && s.media && s.provenance.from === "reference").map((s) => s.id)), out: (Reused & { part: string })[] = [];
  for (const [id, { el }] of markup.parts) {
    if (el.slot === undefined || !slots.has(el.slot)) continue; let last: (Reused & { part: string }) | undefined;
    for (const b of layout[id]?.own ?? []) { if (layout[id]!.hidden.has(b.t)) continue; const roi: Reused["roi"] = [b.x, b.y, Math.min(1, b.x + b.w), Math.min(1, b.y + b.h)]; if (last && last.roi.every((v, i) => Math.abs(v - roi[i]!) < 0.002) && b.t - last.endMs <= frameMs * 1.6) last.endMs = b.t; else if (roi[2] > roi[0] && roi[3] > roi[1]) out.push((last = { part: id, roi, startMs: b.t, endMs: b.t })); }
  }
  return out;
}
