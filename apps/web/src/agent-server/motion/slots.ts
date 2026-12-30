/**
 * Pictures and footage cut out of the reference for the empty image and video slots of a run's spec. The pixels are the
 * video's own, at its full size: never redrawn, sharpened or made up. What a person put in a slot always stays.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { saveUpload, type MotionSource, type Store } from "@stash/data";
import { alreadyShown, partsWithin, readMotionMarkup } from "@stash/maker/motion-studio";
import type { FootageCut, FootageResult } from "@stash/maker/motion-studio/job";
import type { MotionStudioProvenance, MotionStudioRegion, MotionStudioSlot, MotionStudioSpec } from "@stash/schema";
import sharp from "sharp";
import { AgentHttpError } from "../errors";
import { frameAt, frameReader, readFrame, type Frame } from "./frames";
import { MotionJobError, withMotionJob } from "./jobs";
import { alike, covered, placer, SEEN } from "./placed";

type MediaSlot = Exclude<MotionStudioSlot, { kind: "text" }>;
type VideoSlot = Extract<MotionStudioSlot, { kind: "video" }>;
type Reference = Extract<MotionStudioProvenance, { from: "reference" }>;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const cutKey = (p: Reference) => JSON.stringify([p.frameMs, p.region.x, p.region.y, p.region.width, p.region.height, p.cutout === true]);
const sameCut = (a: MotionStudioProvenance, b: MotionStudioProvenance) => a.from === "reference" && b.from === "reference" && cutKey(a) === cutKey(b);

/**
 * What a run may not change by what it sends: a person's own media, where a stored picture came from, and that the
 * piece was rebranded. A picture whose frame or region is new comes back empty, to be cut again. `first` is what the
 * person had when they asked: a slot of theirs that an earlier version left out gets their media back when it returns.
 */
export function keepMedia(sent: MotionStudioSpec, base: MotionStudioSpec | null, first: MotionStudioSpec | null = null): { spec: MotionStudioSpec; problems: string[]; notes: string[] } {
  const problems: string[] = [], notes: string[] = [];
  if (!base) return { spec: { ...sent, slots: sent.slots.map((s) => settle(s, undefined, [], problems)) }, problems, notes };
  const gone = (first?.slots ?? []).filter((s) => s.kind !== "text" && s.media && s.provenance.from === "user" && !base.slots.some((b) => b.id === s.id));
  const old = [...base.slots, ...gone].filter((s): s is MediaSlot => s.kind !== "text");
  const slots = sent.slots.map((s): MotionStudioSlot => {
    const was = old.find((o) => o.id === s.id), own = was?.media && was.provenance.from === "user" ? was : undefined;
    if (!own) return settle(s, was, old, problems);
    if (own.kind !== s.kind) { problems.push(`slot "${s.id}" holds the person's own ${own.kind === "audio" ? "sound" : own.kind}, so it stays ${own.kind === "video" ? "a" : "an"} ${own.kind} slot`); return s; }
    if (s.media && !same(s.media, own.media) || s.provenance.from !== "user") notes.push(`slot "${s.id}" holds the person's own ${own.kind === "audio" ? "sound" : "picture"}, which stays`);
    // The alt text, the crop and the in and out points belong to that file.
    const { alt, crop, inMs, outMs } = own as Partial<Extract<MediaSlot, { kind: "video" }>>;
    return { ...s, media: own.media, provenance: own.provenance, ...(s.kind === "audio" ? { inMs } : { alt, crop }), ...(s.kind === "video" ? { inMs, outMs } : {}) } as MotionStudioSlot;
  });
  // Out of the piece, it would be out of every later version too. Only the person takes it out.
  const shows = (spec: MotionStudioSpec) => new Set([...readMotionMarkup(spec.html).markup.parts.values()].map((p) => p.el.slot)), before = shows(base), after = shows(sent);
  for (const o of base.slots) {
    if (o.kind === "text" || !o.media || o.provenance.from !== "user") continue;
    const what = `slot "${o.id}" holds the person's own ${o.kind === "audio" ? "sound" : "picture"}, which only they can take out`;
    if (!sent.slots.some((s) => s.id === o.id)) problems.push(`${what}; put the slot back${before.has(o.id) ? `, and an element with data-slot="${o.id}" that shows it` : ""}`);
    else if (before.has(o.id) && !after.has(o.id)) problems.push(`${what}, and no element shows it any more; keep one with data-slot="${o.id}"`);
  }
  const theirs = new Set(slots.flatMap((s) => (s.kind !== "text" && s.media && s.provenance.from === "user" ? [s.id] : [])));
  return { spec: { ...sent, ...(base.rebranded ? { rebranded: true as const } : {}), slots, report: { ...sent.report, reused: sent.report.reused.filter((r) => !theirs.has(r.slot)) } }, problems, notes };
}
function settle(s: MotionStudioSlot, was: MediaSlot | undefined, old: readonly MediaSlot[], problems: string[]): MotionStudioSlot {
  if (s.kind === "text" || s.kind === "audio") return s;
  // A stored cut stays a cut, whatever the run calls it.
  const cut = s.media && old.find((o) => o.provenance.from === "reference" && same(o.media, s.media)), now = cut && s.provenance.from === "user" ? { ...s, provenance: cut.provenance } : s;
  // Only a person puts their own media in. A file that a run calls theirs and that is not is refused, or footage of the video could pass for new work.
  if (now.provenance.from === "user") {
    if (now.media && !old.some((o) => o.provenance.from === "user" && same(o.media, now.media))) problems.push(`slot "${s.id}" names media that is not a file the person put in; send it with media null, and with the provenance of its place in the video if it is to be cut from there`);
    return now;
  }
  const known = [...(was ? [was] : []), ...old].find((o) => o.media && o.kind === now.kind && sameCut(o.provenance, now.provenance));
  // How far stored footage reaches is known from the store, never from what a run says.
  if (now.kind === "video" && now.provenance.from === "reference") {
    const { endMs: _, ...from } = now.provenance, reach = known?.provenance.from === "reference" ? known.provenance.endMs : undefined;
    return { ...now, media: known?.media ?? null, provenance: { ...from, ...(reach === undefined ? {} : { endMs: reach }) } };
  }
  return { ...now, media: known?.media ?? null } as MotionStudioSlot;
}

const TINY_PX = 8, FLAT = 10, MOVED = 16, MOVED_SHARE = 0.03, CUT_MS = 45_000, FRAMES_KEPT = 4, AROUND = 4;
/** Two boxes that share this much are the same place of the video. */
const SAME_PLACE = 0.5, LOOKS_AT = 40;
interface Box { left: number; top: number; width: number; height: number }
/** The region in whole pixels of the video, any pixel it touches included. */
export function pixelsOf(r: MotionStudioRegion, width: number, height: number): Box {
  const left = Math.floor(r.x * width + 0.01), top = Math.floor(r.y * height + 0.01);
  return { left, top, width: Math.min(width, Math.ceil((r.x + r.width) * width - 0.01)) - left, height: Math.min(height, Math.ceil((r.y + r.height) * height - 0.01)) - top };
}
const grown = (b: Box, by: number, s: Pick<MotionSource, "width" | "height">): Box => {
  const left = Math.max(0, b.left - by), top = Math.max(0, b.top - by);
  return { left, top, width: Math.min(s.width, b.left + b.width + by) - left, height: Math.min(s.height, b.top + b.height + by) - top };
};
function crop(frame: Buffer, frameWidth: number, b: Box): Buffer {
  const out = Buffer.alloc(b.width * b.height * 3);
  for (let y = 0; y < b.height; y++) { const from = ((b.top + y) * frameWidth + b.left) * 3; frame.copy(out, y * b.width * 3, from, from + b.width * 3); }
  return out;
}
const apart = (a: Uint8Array, i: number, b: ArrayLike<number>, j: number) => Math.max(Math.abs(a[i]! - b[j]!), Math.abs(a[i + 1]! - b[j + 1]!), Math.abs(a[i + 2]! - b[j + 2]!));
function movedShare(a: Buffer, b: Buffer): number {
  let n = 0;
  for (let i = 0; i < a.length; i += 3) if (apart(a, i, b, i) > MOVED) n++;
  return n / (a.length / 3);
}
/** The one colour all round the edge, or null when the edge is not flat. */
export function edgeColour(rgb: Buffer, width: number, height: number): [number, number, number] | null {
  const ring = Math.min(width, height) >= 16 ? 2 : 1, at: number[] = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (y < ring || x < ring || y >= height - ring || x >= width - ring) at.push((y * width + x) * 3);
  const middle = (c: number) => at.map((i) => rgb[i + c]!).sort((a, b) => a - b)[at.length >> 1]!, colour: [number, number, number] = [middle(0), middle(1), middle(2)];
  return at.filter((i) => apart(rgb, i, colour, 0) > FLAT).length <= at.length * 0.02 ? colour : null;
}
/**
 * Takes away a known flat background. How much of a pixel is background follows from its distance to that colour,
 * measured against the strongest pixel next to it. Laid over the same colour again it gives the crop back. Null for a
 * photo: much of it would turn half clear far from any background, where an icon is only so along its outline.
 */
export function withoutBackground(rgb: Buffer, width: number, height: number, bg: readonly [number, number, number]): Buffer | null {
  const REACH = 3, far = new Uint8Array(width * height), out = Buffer.alloc(width * height * 4);
  for (let p = 0; p < far.length; p++) far[p] = apart(rgb, p * 3, bg, 0);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = y * width + x, d = far[p]!;
    if (d <= FLAT) continue;
    let most = d;
    for (let v = Math.max(0, y - REACH); v <= Math.min(height - 1, y + REACH); v++) for (let u = Math.max(0, x - REACH); u <= Math.min(width - 1, x + REACH); u++) most = Math.max(most, far[v * width + u]!);
    const share = d / most, alpha = share >= 0.9 ? 1 : share;
    for (let c = 0; c < 3; c++) out[p * 4 + c] = Math.min(255, Math.max(0, Math.round(bg[c]! + (rgb[p * 3 + c]! - bg[c]!) / alpha)));
    out[p * 4 + 3] = Math.round(alpha * 255);
  }
  let shown = 0, inside = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const a = out[(y * width + x) * 4 + 3]!;
    if (a) shown++;
    if (!a || a === 255) continue;
    let clear = false;
    for (let v = Math.max(0, y - REACH); v <= Math.min(height - 1, y + REACH) && !clear; v++) for (let u = Math.max(0, x - REACH); u <= Math.min(width - 1, x + REACH); u++) if (!out[(v * width + u) * 4 + 3]) { clear = true; break; }
    if (!clear) inside++;
  }
  return inside > shown / 2 ? null : out;
}

const isFilm = (s: MotionStudioSlot): s is VideoSlot => s.kind === "video";
/** The parts, with what is inside them, that the cuts of the reference are said to show already. */
function named(spec: MotionStudioSpec, counts: (s: MediaSlot) => boolean = () => true): Set<string> {
  const { markup } = readMotionMarkup(spec.html);
  return new Set(spec.slots.flatMap((s) => ((s.kind === "image" || s.kind === "video") && s.provenance.from === "reference" && counts(s) ? alreadyShown(spec, markup, s.id) : [])).flatMap((p) => { const info = markup.parts.get(p); return info ? partsWithin(info.el) : []; }));
}
/** The person's own pictures that `base` showed and `spec` hides, because a cut or footage in it is said to show their place already. Asked once the cuts are in: an empty slot hides nothing. */
export function hiddenOwn(spec: MotionStudioSpec, base: MotionStudioSpec): string[] {
  const partsOf = (s: MotionStudioSpec, id: string) => [...readMotionMarkup(s.html).markup.parts].flatMap(([p, { el }]) => (el.slot === id ? [p] : []));
  const visible = (s: MotionStudioSpec, id: string) => { const hides = named(s, (c) => !!c.media); return partsOf(s, id).some((p) => !hides.has(p)); };
  return base.slots.flatMap((o) => {
    if (o.kind === "text" || !o.media || o.provenance.from !== "user" || !visible(base, o.id) || visible(spec, o.id)) return [];
    const own = partsOf(spec, o.id), by = spec.slots.flatMap((s) => { const hides = named(spec, (c) => c.id === s.id && !!c.media); return own.some((p) => hides.has(p)) ? [s.id] : []; });
    return [`slot "${o.id}" holds the person's own picture, which ${list(by)} would hide; take ${list(own)}, or the part it is inside, out of alreadyShows`];
  });
}
const list = (names: readonly string[]) => names.slice(0, 4).map((p) => `"${p}"`).join(", ") + (names.length > 4 ? ` and ${names.length - 4} more` : "");
/** What is wrong between a cut and the live parts over it: words that would be seen twice, and parts that would be seen nowhere. Only parts whose place the numbers tell are looked at. */
function coverNotes(spec: MotionStudioSpec, slot: string, region: MotionStudioRegion, times: readonly number[]): string[] {
  const all = named(spec), own = named(spec, (s) => s.id === slot), placed = placer(spec), twice = new Map<string, number>(), seen = new Set<string>(), away = new Set<string>();
  for (const ms of times) for (const { part, box, exact, words, opacity } of placed(ms)) {
    if (!exact || opacity <= SEEN) continue;
    const share = covered(box, region);
    if (words && share > 0.4 && !all.has(part) && !twice.has(part)) twice.set(part, ms);
    if (own.has(part)) (share > 0.1 ? seen : away).add(part);
  }
  const gone = [...away].filter((p) => !seen.has(p));
  return [
    ...(twice.size ? [`the region also covers ${list([...twice.keys()])}, shown as live text at ${Math.round([...twice.values()][0]!)} ms, so those words may be seen twice; if they are in the cut, name the parts in alreadyShows of this slot, or give a region or a time without them`] : []),
    ...(gone.length ? [`alreadyShows names ${list(gone)}, which ${gone.length === 1 ? "stands" : "stand"} outside the region, so ${gone.length === 1 ? "it" : "they"} would show nowhere; take ${gone.length === 1 ? "it" : "them"} out of alreadyShows`] : []),
  ];
}
/** A still cut that lies over footage which plays the same place of the video: it stands still in the middle of a moving picture. */
function frozenNotes(spec: MotionStudioSpec, only: (slot: string) => boolean): string[] {
  const cut = (id: string | undefined) => spec.slots.find((s) => s.id === id), films = spec.slots.filter(isFilm).filter((s) => s.provenance.from === "reference");
  if (!films.length || !spec.slots.some((s) => s.kind === "image" && s.provenance.from === "reference")) return [];
  const placed = placer(spec), hides = named(spec), found = new Map<string, { film: string; parts: Set<string>; ms: number }>();
  for (let i = 0; i < LOOKS_AT; i++) {
    const ms = Math.round(((i + 0.5) * spec.durationMs) / LOOKS_AT), now = placed(ms).filter((p) => p.opacity > SEEN && p.slot !== undefined);
    for (const [at, film] of now.entries()) {
      const f = cut(film.slot);
      if (!f || !isFilm(f) || f.provenance.from !== "reference") continue;
      const from = f.provenance.region, on = film.exact ? film.box : from;
      for (const still of now.slice(at + 1)) {
        const s = cut(still.slot);
        if (s?.kind !== "image" || s.provenance.from !== "reference" || (!only(s.id) && !only(f.id)) || hides.has(still.part)) continue;
        const { region } = s.provenance, box = still.exact ? still.box : region;
        const under = { x: from.x + ((box.x - on.x) / on.width) * from.width, y: from.y + ((box.y - on.y) / on.height) * from.height, width: (box.width / on.width) * from.width, height: (box.height / on.height) * from.height };
        if (alike(under, region) < SAME_PLACE || covered(under, from) < 0.9) continue;
        const known = found.get(f.id) ?? { film: f.id, parts: new Set<string>(), ms };
        known.parts.add(still.part); found.set(f.id, known);
      }
    }
  }
  return [...found.values()].map(({ film, parts, ms }) => `slot "${film}": ${list([...parts])} ${parts.size === 1 ? "is a still picture of a place" : "are still pictures of places"} this footage also plays (at ${ms} ms), so ${parts.size === 1 ? "it stands" : "they stand"} frozen over the moving picture; name ${parts.size === 1 ? "it" : "them"} in alreadyShows of this slot`);
}
/** How many times larger than in the video a picture is shown, when its part has a size in numbers. */
function enlarged(spec: MotionStudioSpec, slot: string, region: MotionStudioRegion): number {
  const parts = [...readMotionMarkup(spec.html).markup.parts].filter(([, i]) => i.el.slot === slot).map(([p]) => spec.styles[p]);
  return Math.max(0, ...parts.flatMap((s) => [typeof s?.width === "number" ? s.width / (region.width * spec.width) : 0, typeof s?.height === "number" ? s.height / (region.height * spec.height) : 0]).filter(Number.isFinite));
}

/** H.264 takes even sizes only: the region grows by a pixel where the video has one more, and loses one where it has not. */
const even = (b: Box, s: Pick<MotionSource, "width" | "height">): Box => {
  const fit = (at: number, size: number, of: number): [number, number] => (size % 2 === 0 ? [at, size] : at + size < of ? [at, size + 1] : at > 0 ? [at - 1, size + 1] : [at, size - 1]);
  const [left, width] = fit(b.left, b.width, s.width), [top, height] = fit(b.top, b.height, s.height);
  return { left, top, width, height };
};
const thousandth = (n: number) => Math.round(n * 1000) / 1000;
interface Footage { startMs: number; inMs: number; outMs: number; endMs: number; frame: number; frames: number }
/**
 * Which frames a video slot needs, and how the slot then points at them. Its length is its own in and out point, or else
 * the time its scene shows it. The file starts on a whole frame, so `inMs` makes up for a `frameMs` inside one. Times
 * are rounded down to a millisecond, so a frame may start up to one later and still be the one on screen: that is in
 * `inMs` too, less the tenth the player adds itself and a hair against rounding.
 */
export function footageOf(spec: MotionStudioSpec, slot: VideoSlot, from: Pick<Reference, "frameMs">, source: Pick<MotionSource, "fps" | "durationMs">): Footage | null {
  const { markup } = readMotionMarkup(spec.html), own = [...markup.parts].filter(([, i]) => i.el.slot === slot.id).map(([p]) => p);
  const scenes = (spec.scenes ?? []).filter((s) => { const inside = s.parts.flatMap((p) => { const part = markup.parts.get(p); return part ? partsWithin(part.el) : []; }); return own.some((p) => inside.includes(p)); });
  const opens = scenes.length ? Math.min(...scenes.map((s) => s.startMs)) : 0, closes = scenes.length ? Math.max(...scenes.map((s) => s.endMs)) : spec.durationMs;
  const startMs = slot.startMs ?? opens, long = slot.outMs !== undefined ? slot.outMs - (slot.inMs ?? 0) : (closes - startMs) * (slot.rate ?? 1);
  if (!(long > 0)) return null;
  const first = frameAt(from.frameMs, source).frame, last = frameAt(from.frameMs + long - 1, source).frame, inMs = Math.max(0, thousandth(from.frameMs + 0.89 - (first * 1000) / source.fps));
  return { startMs, inMs, outMs: thousandth(inMs + long), endMs: Math.min(source.durationMs, Math.round(from.frameMs + long)), frame: first, frames: last - first + 1 };
}
interface Wanted { slot: VideoSlot; box: Box; need: Footage }
/** Cuts all the footage of a hand-in in one job. Gives the stored file or the reason there is none, by slot. */
async function cutFootage(file: string, source: MotionSource, wanted: readonly Wanted[], store: Store, uploads: string[], signal: AbortSignal, until: AbortSignal, endsAt: number): Promise<Map<string, { path: string } | { why: string }>> {
  const LATE = "cutting the footage took too long; send this slot again in a patch, or give it a smaller region or a shorter time", out = new Map<string, { path: string } | { why: string }>();
  let working = false;
  const because = (e: unknown) => (!working ? "another video is being worked on; send this slot again in a patch in a minute" : until.aborted || (e instanceof MotionJobError && e.reason === "timeout") ? LATE : "the footage could not be cut");
  try {
    await withMotionJob(until, (s) => { working ||= !s.waiting; }, () => {}, async (dir, run) => {
      const report = join(dir, "cuts.json"), cuts = wanted.map(({ box, need }, i): FootageCut => ({ out: join(dir, `${i}.mp4`), frame: need.frame, frames: need.frames, ...box }));
      let why = LATE;
      try { await run({ kind: "cut", file, width: source.width, height: source.height, fps: source.fps, cuts, report, timeoutMs: Math.max(1, endsAt - Date.now() - 1000) }); }
      catch (e) { if (signal.aborted) throw e; why = because(e); }
      let results: FootageResult[] = [];
      try { results = JSON.parse(readFileSync(report, "utf8")) as FootageResult[]; } catch { /* not even the first one was done */ }
      for (const [i, { slot }] of wanted.entries()) {
        const r = results[i];
        if (!r || "why" in r) { out.set(slot.id, { why: r?.why ?? why }); continue; }
        const { path } = saveUpload(readFileSync(cuts[i]!.out), store);
        uploads.push(path); out.set(slot.id, { path });
      }
    }, "interactive");
  } catch (e) {
    if (signal.aborted) throw e;
    for (const { slot } of wanted) if (!out.has(slot.id)) out.set(slot.id, { why: because(e) });
  }
  return out;
}

/** `endMs` is set for footage, whose first frame is the picture. */
export interface Cut { slot: string; width: number; height: number; atMs: number; endMs?: number; cutout: boolean; png: Buffer }
/** `notes` say what is wrong with a cut, and why a slot stayed empty. */
export interface Filled { spec: MotionStudioSpec; cuts: Cut[]; notes: string[] }
/** Fills the empty image and video slots of `only` that say where their picture is in the video. A slot that cannot be filled stays empty, with the reason; it never costs the run its work. Every new upload is added to `uploads`, for the caller to remove if the spec is not stored. */
export async function fillSlots(file: string, source: MotionSource, spec: MotionStudioSpec, only: (slot: string) => boolean, store: Store, uploads: string[], signal: AbortSignal): Promise<Filled> {
  const wanted = spec.slots.flatMap((s) => (s.kind === "image" && !s.media && s.provenance.from === "reference" && only(s.id) ? [{ slot: s, from: s.provenance }] : [])).sort((a, b) => a.from.frameMs - b.from.frameMs);
  const films = spec.slots.flatMap((s) => (s.kind === "video" && s.provenance.from === "reference" && only(s.id) ? [{ slot: s, from: s.provenance }] : []));
  const done: Filled = { spec, cuts: [], notes: frozenNotes(spec, only) };
  if (!wanted.length && !films.length) return done;
  const bin = await frameReader(file, signal), endsAt = Date.now() + CUT_MS, until = AbortSignal.any([signal, AbortSignal.timeout(CUT_MS)]), frames = new Map<number, Frame>(), made = new Map<string, { path: string; cut: Cut }>(), filled = new Map<string, string>(), pointed = new Map<string, Partial<VideoSlot>>();
  const read = async (n: number) => {
    const known = frames.get(n) ?? await readFrame(bin, file, source, n, source.width, source.height, until);
    frames.set(n, known);
    if (frames.size > FRAMES_KEPT) frames.delete(frames.keys().next().value!);
    return known;
  };
  const cutFilms = async () => {
    const jobs: (Wanted & { from: Reference })[] = [];
    for (const { slot, from } of films) {
      const say = (what: string) => done.notes.push(`slot "${slot.id}": ${what}`), empty = (why: string) => say(`left ${slot.media ? "as it was" : "empty"}, because ${why}`);
      if (from.frameMs >= source.durationMs) { empty(`${from.frameMs} ms is after the end of the video, which is ${source.durationMs} ms long`); continue; }
      const need = footageOf(spec, slot, from, source), whole = pixelsOf(from.region, source.width, source.height), box = even(whole, source);
      if (!need) { empty("it has no time to show its footage in; look at its startMs, inMs and outMs and at its scene"); continue; }
      if (whole.width < TINY_PX || whole.height < TINY_PX) { empty(`the region is only ${whole.width}x${whole.height} pixels of the video; give the whole picture`); continue; }
      const points = { startMs: need.startMs, inMs: need.inMs, outMs: need.outMs };
      // Stored footage that reaches far enough is used again.
      if (slot.media && (from.endMs ?? 0) >= need.endMs - 1) { pointed.set(slot.id, points); continue; }
      jobs.push({ slot, from, box, need });
    }
    if (!jobs.length) return;
    const results = await cutFootage(file, source, jobs, store, uploads, signal, until, endsAt);
    for (const { slot, from, box, need } of jobs) {
      const say = (what: string) => done.notes.push(`slot "${slot.id}": ${what}`), got = results.get(slot.id)!;
      if ("why" in got) { say(`left ${slot.media ? "as it was" : "empty"}, because ${got.why}`); continue; }
      filled.set(slot.id, got.path);
      pointed.set(slot.id, { startMs: need.startMs, inMs: need.inMs, outMs: need.outMs, provenance: { from: "reference", frameMs: from.frameMs, endMs: need.endMs, region: from.region } });
      if (from.cutout) say("cutout is for pictures only, so the footage keeps its background");
      coverNotes(spec, slot.id, from.region, [0.1, 0.5, 0.9].map((k) => from.frameMs + k * (need.endMs - from.frameMs))).forEach(say);
      const larger = enlarged(spec, slot.id, from.region);
      if (larger > 1.5) say(`it is shown ${larger.toFixed(1)} times larger than in the video, so it will look soft`);
      const start = await readFrame(bin, file, source, need.frame, source.width, source.height, signal).catch((e: unknown) => { if (signal.aborted) throw e; return null; });
      if (!start) continue;
      const png = await sharp(crop(start.pixels, source.width, box), { raw: { width: box.width, height: box.height, channels: 3 } }).png().toBuffer();
      done.cuts.push({ slot: slot.id, width: box.width, height: box.height, atMs: start.atMs, endMs: need.endMs, cutout: false, png });
    }
  };
  const cutPictures = async () => {
    for (const { slot, from } of wanted) {
      const say = (what: string) => done.notes.push(`slot "${slot.id}": ${what}`), empty = (why: string) => say(`left empty, because ${why}`);
      if (from.frameMs > source.durationMs) { empty(`${from.frameMs} ms is after the end of the video, which is ${source.durationMs} ms long`); continue; }
      const box = pixelsOf(from.region, source.width, source.height);
      if (box.width < TINY_PX || box.height < TINY_PX) { empty(`the region is only ${box.width}x${box.height} pixels of the video; give the whole picture`); continue; }
      const key = cutKey(from), twin = made.get(key);
      if (twin) { filled.set(slot.id, twin.path); done.cuts.push({ ...twin.cut, slot: slot.id }); continue; }
      try {
        const now = await read(frameAt(from.frameMs, source).frame), pixels = crop(now.pixels, source.width, box), first: [number, number, number] = [pixels[0]!, pixels[1]!, pixels[2]!];
        let most = 0;
        for (let i = 0; i < pixels.length; i += 3) most = Math.max(most, apart(pixels, i, first, 0));
        if (most <= FLAT) { empty(`that region holds one flat colour at ${now.atMs} ms and no picture; look at the frame and give the right time and region`); continue; }
        // A picture that has come to rest is the same as in one of the frames beside it.
        const beside = await Promise.all([now.frame - 1, now.frame + 1].filter((n) => n >= 0 && n <= frameAt(source.durationMs, source).frame).map(read)), others = beside.filter((f) => f.frame !== now.frame);
        if (others.length && others.every((f) => movedShare(pixels, crop(f.pixels, source.width, box)) > MOVED_SHARE)) say(`the picture is still moving, fading or blurred at ${now.atMs} ms; a frame where it rests would be sharper`);
        coverNotes(spec, slot.id, from.region, [now.atMs]).forEach(say);
        // A region that hugs the icon has its background just outside it.
        const wider = grown(box, AROUND, source), bg = from.cutout ? (edgeColour(pixels, box.width, box.height) ?? edgeColour(crop(now.pixels, source.width, wider), wider.width, wider.height)) : null;
        const clear = bg && withoutBackground(pixels, box.width, box.height, bg);
        if (bg && !clear) say("this looks like a photo and not an icon, so cutout would eat into it; the background was kept");
        if (from.cutout && !bg) say("there is no one flat colour all round it, so the background was kept; give a region with a little plain background on every side, or do without cutout");
        const larger = enlarged(spec, slot.id, from.region);
        if (larger > 1.5) say(`it is shown ${larger.toFixed(1)} times larger than in the video, so it will look soft`);
        const png = await sharp(clear || pixels, { raw: { width: box.width, height: box.height, channels: clear ? 4 : 3 } }).png({ compressionLevel: 9 }).toBuffer();
        const cut: Cut = { slot: slot.id, width: box.width, height: box.height, atMs: now.atMs, cutout: !!clear, png }, { path } = saveUpload(png, store);
        uploads.push(path); made.set(key, { path, cut }); filled.set(slot.id, path); done.cuts.push(cut);
      } catch (e) {
        if (signal.aborted) throw e;
        empty(until.aborted ? "cutting the pictures took too long; send this slot again in a patch" : e instanceof AgentHttpError ? e.message : "the picture could not be cut");
      }
    }
  };
  // Both end before the caller hears of a failure, so that no file is stored behind its back.
  for (const r of await Promise.allSettled([cutPictures(), cutFilms()])) if (r.status === "rejected") throw r.reason;
  done.spec = { ...spec, slots: spec.slots.map((s) => ({ ...s, ...pointed.get(s.id), ...(filled.has(s.id) ? { media: { root: "store", path: filled.get(s.id)! } } : {}) }) as MotionStudioSlot) };
  return done;
}
