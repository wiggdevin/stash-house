/** What a project keeps of a measured video: its facts, its shots, what could not be read, and the pages a model reads. */
import { MOTION_BRIEF_PAGE_MAX, type MotionMeasured, type MotionSource } from "@stash/data";
import { measurementPage, type Measurement, type MeasurementView } from "@stash/maker/motion-studio/measurement";
import { BRIEF_PAGE_BYTES } from "./brief";

/** Room for the heading and for what the brief itself puts around a page. */
const PAGE_CHARS = BRIEF_PAGE_BYTES - 700;
/** A run reads the whole brief, and this is about as much as one can read and still have room to work. */
export const MEASURED_PAGES_MAX = 40;
const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;

export const sourceFacts = (m: Measurement): Omit<MotionSource, "file"> => ({ width: m.source.width, height: m.source.height, durationMs: Math.round(m.source.durationMs), fps: Math.round(1_000_000 / m.source.frameMs) / 1000 });
/**
 * Whether anything in the clip changes. Only a clip in which nothing at all does counts as still: a cut, footage, a part
 * that comes or goes, or a shot the measuring was not sure of is taken as motion.
 */
export function hasMotion(m: Measurement): boolean {
  if (m.shots.length > 1 || m.transitions.length) return true;
  return m.shots.some((s) => s.kind !== "graphics" || s.camera.moving || s.camera.spans.length > 0 || s.ground.length > 1 || !!s.cardRow?.moves.length
    || s.parts.some((p) => p.moves.length > 0 || !!p.recolors?.length || !!p.letters?.length || p.visible.length !== 1 || p.startsBy !== "shot" || p.endsBy !== "shot"));
}
export const summaryOf = (m: Measurement): MotionMeasured => ({
  shots: m.shots.map((s, i) => ({ startMs: s.startMs, endMs: s.endMs, label: `Shot ${i + 1}` })),
  unmeasured: m.shots.flatMap((s) => s.unmeasured.map(({ what, reason, startMs, endMs }) => ({ what, reason, ...(startMs === undefined ? {} : { startMs }), ...(endMs === undefined ? {} : { endMs }) }))),
});

const FRAME_TIMES = new Set(["t", "startMs", "endMs", "settleMs", "firstMs"]);
/**
 * The measurement with its frame times as whole ms, rounded down as the preview and the MP4 do. Given 2772.7, a model
 * writes 2773, and the frame drawn at 2772 still shows what was there before the cut.
 */
export function onFrames(m: Measurement): Measurement {
  const { frameMs } = m.source;
  const whole = (ms: number) => { const frame = Math.round(ms / frameMs) * frameMs; return Math.floor((Math.abs(ms - frame) < 0.06 ? frame : ms) + 1e-6); };
  const walk = (v: unknown, key = ""): unknown => (typeof v === "number" ? (FRAME_TIMES.has(key) ? whole(v) : v) : Array.isArray(v) ? v.map((x) => walk(x)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)])) : v);
  return { ...(walk(m) as Measurement), source: m.source };
}

const ABOUT: Record<MeasurementView, string> = {
  overview: "The clip and its shots. Times are ms, boxes are shares of the frame from 0 to 1, colours are red, green, blue. Text is never read out: look at the frames for the words.",
  parts: "Parts with their moves. A curve is a cubic bezier with its times and its miss.",
  boxes: "Where each part is, frame by frame, for moves that have no curve.",
};
/** One line for each thing, so that a page that is cut is cut between two. */
function pagesOf(m: Measurement, view: MeasurementView, original: boolean): string[] {
  const out: string[] = [];
  for (let from: number | null = 0; from !== null;) {
    const p = measurementPage(m, { view, from, maxChars: PAGE_CHARS }), last = p.from + p.items.length;
    if (!p.items.length) break;
    out.push(`${original ? ABOUT[view].replace(/ Text is never read out:.*$/, "") : ABOUT[view]} ${view}, ${p.from + 1} to ${last} of ${p.total}:\n${p.items.map((i) => JSON.stringify(i)).join("\n")}`);
    from = p.next;
  }
  // One thing alone can be longer than a page: a brief entry has its own limit, and the brief cuts it into pages.
  return out.flatMap((t) => Array.from({ length: Math.ceil(t.length / MOTION_BRIEF_PAGE_MAX) }, (_, i) => t.slice(i * MOTION_BRIEF_PAGE_MAX, (i + 1) * MOTION_BRIEF_PAGE_MAX)));
}
/**
 * What could not be measured comes first, in words. When the rest is more than a run can read, the frame by frame boxes go first and the page says so.
 * An Original project takes only the motion, so it is not told what could not be read: nothing has to be got back.
 */
export function measuredBrief(m: Measurement, original = false): string[] {
  const { unmeasured } = summaryOf(m), read = original ? { ...m, shots: m.shots.map((s) => ({ ...s, unmeasured: [] })) } : m, all = (["overview", "parts", "boxes"] as const).flatMap((v) => pagesOf(read, v, original)), cost = (t: string) => Math.ceil(Buffer.byteLength(t) / PAGE_CHARS);
  const kept: string[] = [];
  let pages = 0;
  for (const t of all) { if ((pages += cost(t)) > MEASURED_PAGES_MAX) break; kept.push(t); }
  const left = all.length - kept.length, at = (g: MotionMeasured["unmeasured"][number]) => (g.startMs === undefined ? "" : ` (${seconds(g.startMs)}${g.endMs === undefined ? "" : ` to ${seconds(g.endMs)}`})`);
  const gaps = unmeasured.slice(0, 60).map((g) => `- ${g.what}${at(g)}: ${g.reason}`.slice(0, 300));
  return [[
    original ? "The motion measured in the reference video, for its rhythm, easing and order. It can be wrong or incomplete." : gaps.length ? `WHAT THE MEASURING COULD NOT READ\nLook at the frames for these. Do not guess them. If one matters and you leave it out, say so in the report.\n${gaps.join("\n")}${unmeasured.length > gaps.length ? `\n- and ${unmeasured.length - gaps.length} more, listed with their shots` : ""}` : "The measuring reports nothing that it could not read. It can still be wrong: check it against the frames.",
    ...(left ? [`${left} of the ${all.length} pages of measurements are left out, because they are more than a run can read. What is missing is at the end of the list: overview, parts, boxes. Look at the frames for it.`] : []),
  ].join("\n\n"), ...kept];
}
