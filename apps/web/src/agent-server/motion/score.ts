/** How well a version matches the video. `scoreOf` is the one place that says so: the screen, a run's events and its replay all ask there. */
import { memberCounts, partsWithin, readMotionMarkup, TOLERANCE_MS } from "@stash/maker/motion-studio";
import type { ScoreSummary, UnreadCheck } from "@stash/maker/motion-studio/job";
import type { MotionStudioSpec, StoreScope } from "@stash/schema";
import { listProblems } from "./specs";
import { openMotionStore } from "./state";

/** Null: it was not measured. */
export type MotionScore = { verdict: "pass" | "miss" | "not_fully_measured"; matched: number; total: number; /** Moves that could not be compared. */ unmeasured: number; /** What it says about looks, in words. */ notes: string[] } | null;
/** What is kept of a score: all that the measuring said, for the maker and the auditor. */
export type StoredScore = ScoreSummary & { /** The share of the piece that is footage cut from the video, which always matches itself. */ originalFootage: number };

const VERDICTS: ReadonlySet<unknown> = new Set<StoredScore["verdict"]>(["pass", "miss", "not_fully_measured"]);
const KINDS: ReadonlySet<unknown> = new Set<UnreadCheck["kind"]>(["check", "reference", "footage"]), wordsOrNull = (x: unknown) => x === null || typeof x === "string";
const isUnread = (x: unknown): x is UnreadCheck => { const u = x as UnreadCheck | null; return !!u && KINDS.has(u.kind) && wordsOrNull(u.part) && wordsOrNull(u.move) && Number.isFinite(u.startMs) && Number.isFinite(u.endMs) && typeof u.why === "string"; };
/** Null for anything that is not a score, so that a damaged one reads as "not measured" and never as a match. */
export function readScore(json: string | null): StoredScore | null {
  if (json === null) return null;
  try {
    const s = JSON.parse(json) as Omit<StoredScore, "unread" | "unreadMore" | "unchecked"> & { unread?: unknown; unreadMore?: unknown; unchecked?: unknown }, whole = (t: ScoreSummary["motion"]["moves"]) => [t.matched, t.of, t.notMeasured].every(Number.isFinite);
    // Scores from before the unread checks were named have none of them. What cannot be understood is counted, never dropped in silence, and a pass has nothing open.
    const given: unknown[] = Array.isArray(s.unread) ? s.unread : [], unread = given.filter(isUnread), more = Number.isInteger(s.unreadMore) && (s.unreadMore as number) > 0 ? (s.unreadMore as number) : 0;
    if (s.verdict === "pass" && (given.length || (s.unread !== undefined && !Array.isArray(s.unread)) || (s.unreadMore !== undefined && s.unreadMore !== 0) || s.openGaps || s.picture.faults || [s.motion.moves, s.motion.parts].some((t) => t.notMeasured || t.matched !== t.of))) return null;
    return VERDICTS.has(s.verdict) && whole(s.motion.moves) && whole(s.motion.parts) && Number.isFinite(s.picture.faults) && Number.isFinite(s.openGaps) && Array.isArray(s.corrections) && s.corrections.every((c) => typeof c === "string") ? { ...s, unread, unreadMore: more + given.length - unread.length, unchecked: Array.isArray(s.unchecked) ? s.unchecked.filter((x) => typeof x === "string") : [] } : null;
  } catch { return null; }
}
/** An auditor's opinion is not a score and never becomes one. */
export const scoreOf = (scope: StoreScope, projectId: string, revision: number): MotionScore => {
  const s = readScore(openMotionStore(scope).score(projectId, revision));
  return s && { verdict: s.verdict, matched: s.motion.moves.matched, total: s.motion.moves.of, unmeasured: s.motion.moves.notMeasured, notes: notesOf(s) };
};

const things = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** The corrections about how it looks, not how it moves: these words come from score/summary.ts. */
const LOOKS = /^Missing: |missing from the picture|looks? different|another colour|does not have|has nothing there|is missing from the render|not in the reference|is missing from \d/;
/** The correction about the piece's length, from score/summary.ts too. */
export const LENGTH = /^The spec runs \d+ ms and the reference /;
/** Whether interaction states are why a piece outlasts its video: it has some, and they start where the video has ended at the latest. load, loop, scroll and an inview that starts the piece are no states. */
export function longerForStates(spec: MotionStudioSpec, videoMs: number): boolean {
  const at = new Map(spec.markers.map((m) => [m.id, m.t]));
  const from = spec.interactions.filter((i) => !["load", "loop", "scroll"].includes(i.trigger)).map((i) => ({ trigger: i.trigger, t: at.get(i.from)! })).filter((i) => i.trigger !== "inview" || i.t > 0).map((i) => i.t);
  return spec.durationMs > videoMs && from.length > 0 && Math.min(...from) <= videoMs + TOLERANCE_MS;
}
const FOOTAGE = "Part of the piece is footage cut from the video. It matches itself, so it proves nothing.";
const OPEN = "Nothing was found wrong, but part of it could not be read, so this is not a full match.";
/** Names and reasons come from the measuring and from the piece: data, held to one line and a length. */
const words = (text: string, max = 120) => { const line = text.replace(/\s+/g, " ").trim(); return line.length > max ? `${line.slice(0, max - 3)}...` : line; }, reason = (u: UnreadCheck) => words(u.why, 400).replace(/\.?$/, ".");
/** The spec's own part in the name of a check, such as `card, piece 2 of 3` or `title: colour`. Null when it names none, such as `p4 (measured)` or `camera 1`. */
export const unreadPart = (u: UnreadCheck): string | null => /^([\w.-]+)(?:, piece \d+ of \d+)?(?:: (?!footage$).+)?$/.exec(u.part ?? "")?.[1] ?? null;
const footageNote = (s: StoredScore, listed: readonly UnreadCheck[]) => (s.originalFootage > 0 && !listed.some((u) => u.kind === "footage") ? [FOOTAGE] : []);
const openCount = (s: StoredScore) => s.unread.length + s.unreadMore;
/** An unread check for a person: `Side label, fades in at 1.2 to 1.45 s: could not be read. ...` */
function unreadNote(u: UnreadCheck): string {
  const s = (ms: number) => Number((ms / 1000).toFixed(2)), name = u.part === null ? "The video" : u.part.includes("(measured)") ? "An unnamed part" : words(u.part).replace(/[-_]+/g, " "), when = `${s(u.startMs)} to ${s(u.endMs)} s`;
  const what = u.move !== null ? `, ${words(u.move)} at ${when}` : `${u.kind === "check" && unreadPart(u) ? ", its whole path" : ""} from ${when}`, why = reason(u);
  return `${name.charAt(0).toUpperCase()}${name.slice(1)}${what}: could not be ${u.kind === "footage" ? "judged" : "read"}. ${why.charAt(0).toUpperCase()}${why.slice(1)}`;
}
/** Why it is not a pass, first: a screen that shows only the counts would read as one. */
function notesOf(s: StoredScore): string[] {
  const open = [...s.unread.map(unreadNote), ...(s.unreadMore ? [`${things(s.unreadMore, "more check")} could not be read.`] : [])];
  // An older score says it in its corrections.
  if (s.verdict === "not_fully_measured") return [...(s.corrections.length ? s.corrections : [OPEN]), ...open, ...footageNote(s, s.unread), ...(s.unchecked ?? [])];
  const out = s.picture.faults ? [`${things(s.picture.faults, "thing looks", "things look")} different from the video, or ${s.picture.faults === 1 ? "is" : "are"} missing or too many.`, ...s.corrections.filter((c) => LOOKS.test(c))] : s.verdict === "miss" ? ["This is not a match: the motion or the size differs."] : [];
  return [...out, ...(open.length ? open : s.openGaps ? [`${things(s.openGaps, "place")} in the video could not be read.`] : []), ...(s.unchecked ?? [])];
}

/** Whether a part, or a member of a split part such as `title.3`, is one that a selection holds. */
export function chosenParts(spec: MotionStudioSpec, selection: readonly string[]): (part: string) => boolean {
  const { markup } = readMotionMarkup(spec.html), counts = memberCounts(spec, markup), chosen = new Set(selection.flatMap((p) => { const info = markup.parts.get(p); return info ? partsWithin(info.el) : [p]; }));
  return (part) => { const [, of, n] = /^(.+)\.(\d+)$/.exec(part) ?? []; return chosen.has(part) || (of !== undefined && Number(n) < (counts[of] ?? 0) && chosen.has(of)); };
}
/** The parts a correction names at its start: `card (with title, badge and 2 more) in shot s1: ...`. Lines about no part name none. */
export function partsNamed(correction: string): string[] {
  const [, first, others] = /^([\w.-]+)(?: \(with ([^)]*)\))?(?:, (?:all \d+|\d+ of \d+) pieces)?(?: in shot [^:]+)?: /.exec(correction) ?? [];
  return first === undefined || first === "Missing" ? [] : [first, ...(others ?? "").replace(/ and \d+ more$/, "").split(", ").filter(Boolean)];
}

const VERDICT: Record<StoredScore["verdict"], string> = { pass: "it matches everywhere it was measured", miss: "it does not match yet", not_fully_measured: "NOT a pass. Nothing was found wrong, but part of it could not be compared" };
const unreadIntro = (footage: boolean) => `Could not be read, so nobody knows yet whether it matches. These are not faults and not things to change by themselves${footage ? ", unless a line says what to do" : ""}. Look at those times with motion_view_frames and compare them by eye; only a difference you see there counts:`;
/** What the list of unread checks may count on, however long the corrections are. */
const UNREAD_BYTES = 700;
const unreadLine = (u: UnreadCheck): string => `${u.part === null ? "the video" : words(u.part)}, ${u.move !== null ? `"${words(u.move)}", ` : u.kind === "footage" ? "footage, " : unreadPart(u) ? "its whole path, " : ""}${u.startMs} to ${u.endMs} ms: ${reason(u)}`;
/** The corrections a run could act on: all of them, or those about its parts. */
export const correctionsFor = (s: StoredScore, only: ((part: string) => boolean) | null): string[] =>
  (s.verdict === "not_fully_measured" ? [] : only ? s.corrections.filter((c) => partsNamed(c).some(only)) : s.corrections);
/** The measured facts for a model, in at most `maxBytes`. With a selection it gets only the corrections it could act on, and what is unread about those parts or about no part. */
export function measuredLines(s: StoredScore, revision: number, only: ((part: string) => boolean) | null, maxBytes: number): string {
  const { moves, parts } = s.motion, tally = (t: typeof moves, what: string) => `${t.matched} of ${t.of} ${what} match${t.notMeasured ? ` and ${t.notMeasured} could not be compared` : ""}`;
  const open = s.verdict === "not_fully_measured", mine = correctionsFor(s, only), away = open ? 0 : s.more + s.corrections.length - mine.length;
  const listed = only ? s.unread.filter((u) => { const part = unreadPart(u); return part === null || only(part); }) : s.unread, unlisted = openCount(s) - listed.length;
  const intro = [
    `MEASURED: the server drew revision ${revision} and compared it with the video, frame by frame.`,
    `Result: ${VERDICT[s.verdict]}. ${tally(moves, "moves")}. ${tally(parts, "whole paths")}. ${s.picture.faults ? `${things(s.picture.faults, "fault")} in how it looks.` : s.picture.ok ? "No fault was found in how it looks, as far as measuring can tell." : "How it looks was not settled."}${s.openGaps && !openCount(s) ? ` ${things(s.openGaps, "place")} in the video could not be read.` : ""}`,
    ...(s.unchecked?.length ? [`Never checked by measuring, so only your eyes can: ${s.unchecked.join(" ")}`] : []), ...(open ? s.corrections : []), ...(open ? footageNote(s, listed) : []),
    ...(only && !open && s.verdict !== "pass" ? [mine.length ? "Corrections about the selected parts:" : "No correction is about the selected parts. The faults are elsewhere in the piece, which this run cannot change."] : mine.length ? ["Corrections, the largest fault first:"] : []),
  ].join("\n");
  const rest = away && mine.length ? `\n(${things(away, "other fault")} ${away === 1 ? "is" : "are"} not listed${only ? ", or not about the selected parts" : ""}.)` : "";
  const head = listProblems(intro, mine, maxBytes - Buffer.byteLength(rest) - (openCount(s) ? UNREAD_BYTES : 0)) + rest;
  const tail = unlisted ? `\n(${things(unlisted, listed.length ? "more check" : "check")} could not be read and ${unlisted === 1 ? "is" : "are"} not listed${only ? ", or not about the selected parts" : ""}.)` : "";
  return head + (listed.length ? listProblems(`\n${unreadIntro(listed.some((u) => u.kind === "footage"))}`, listed.map(unreadLine), maxBytes - Buffer.byteLength(head) - Buffer.byteLength(tail)) : "") + tail;
}
