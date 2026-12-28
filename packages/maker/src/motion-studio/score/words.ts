import type { ScoreRow } from "./run";
import type { Area } from "./residual";
import { inPlace, inTime, SAME } from "./energy";

/** The end of a reason that only a look at both videos can settle. */
export const BY_EYE = "so compare it by eye";
const side = (n: number, plus: string, minus: string) => (n > 0 ? plus : minus), pct = (n: number) => `${(Math.abs(n) * 100).toFixed(1)}% of the frame`, ms = (n: number) => Math.round(n);
const late = (n: number) => `${Math.abs(ms(n))} ms ${side(n, "late", "early")}`, fix = (n: number) => `${Math.abs(ms(n))} ms ${side(n, "earlier", "later")}`;
const whole = (n: number) => Math.round(n * 100);
/** Where a box sits, in words and in numbers. */
export function where(b: Area["box"]): string {
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2, v = cy < 1 / 3 ? "top" : cy > 2 / 3 ? "bottom" : "", h = cx < 1 / 3 ? "left" : cx > 2 / 3 ? "right" : "";
  return `${b.w > 0.8 && b.h > 0.8 ? "across the frame" : v || h ? `at the ${[v, h].filter(Boolean).join(" ")}` : "in the middle"} (x ${whole(b.x)} to ${whole(b.x + b.w)}%, y ${whole(b.y)} to ${whole(b.y + b.h)}%)`;
}
const places = (dx: number, dy: number, least: number) => ([[dx, side(dx, "too far right", "too far left")], [dy, side(dy, "too low", "too high")]] as [number, string][]).filter(([n]) => Math.abs(n) > least).map(([n, s]) => `${pct(n)} ${s}`).join(" and ");

/** One sentence for a difference the whole-frame check found. */
export function areaLine(a: Area & { parts: string[]; shot: string | null }): string {
  const who = `${a.shot ? `Shot ${a.shot}, ` : ""}${a.parts.length ? a.parts.slice(0, 3).join(", ") : "nothing in the key"}`, when = `from ${ms(a.fromMs)} to ${ms(a.toMs)} ms`, at = where(a.box);
  if (a.lateMs !== undefined) return `${who}: is ${late(a.lateMs)} ${when}, ${at}. Move it ${fix(a.lateMs)}.`;
  if (a.dx !== undefined) return `${who}: is ${places(a.dx, a.dy!, 0.01)} ${when}, ${at}.`;
  if (a.colour) return `${who}: has another colour than the reference ${when}, ${at}.`;
  if (a.kind === "different") return `${who}: looks different from the reference ${when}, ${at}.`;
  return a.kind === "missing" ? `${who}: something in the reference is missing from the render ${when}, ${at}.` : `${who}: something shows that is not in the reference ${when}, ${at}.`;
}

/** One plain sentence or two a maker can act on. Empty when the row's only fault is told by an area. */
export function instructionFor(r: ScoreRow): string {
  const at = `${r.shot ? `Shot ${r.shot}, ` : ""}${r.part}${r.what ? `, "${r.what}"` : ""}`;
  if (r.status === "unmeasured") return `${at}: not measured. ${r.why}.`;
  const lines: string[] = [], p = r.position;
  if (r.why === "does not move" || r.why === "does not change") lines.push(`nothing changes here, but the reference changes ${ms(r.refMs![0]) === ms(r.refMs![1]) ? `at ${ms(r.refMs![0])} ms` : `from ${ms(r.refMs![0])} to ${ms(r.refMs![1])} ms`}. Add this move.`);
  if (r.startOffMs !== undefined && !inTime(r.startOffMs)) lines.push(`starts ${late(r.startOffMs)}. Start it ${fix(r.startOffMs)}.`);
  if (r.endOffMs !== undefined && !inTime(r.endOffMs)) lines.push(`settles ${late(r.endOffMs)}. Let it settle ${fix(r.endOffMs)}.`);
  if (r.why === "amount") lines.push(`changes ${r.changeRatio!.toFixed(1)} times as much as the reference. ${r.changeRatio! < 1 ? "Something in this move is missing or travels too short a distance." : "Something extra moves here, or it travels too far."}`);
  if (r.why === "does not stay") lines.push(`changes, but the new picture does not stay: at ${ms(r.brokenAt!)} ms it no longer looks like the reference. Hold it.`);
  if (r.why === "looks") {
    if (r.brokenAt !== undefined) lines.push(`should stay as it is, but looks different at ${ms(r.brokenAt)} ms (likeness ${r.likeness![0].toFixed(2)}, needs ${SAME}).`);
    else { const from = r.method === "cut" ? [0, 1] : [0, 2], k = from.reduce((a, b) => (r.likeness![b]! < r.likeness![a]! ? b : a)); lines.push(`looks different ${r.method === "cut" ? ["just before", "right after"][k] : ["before", "during", "after"][k]} the change (likeness ${r.likeness![k]!.toFixed(2)}, needs ${SAME}). Check that the right element is there, with its colour, size and place.`); }
  }
  if (p?.status === "miss") {
    if (p.missing) lines.push(`has no box at ${p.missing} of ${p.compared + p.missing} times where the reference shows it, first at ${ms(p.missingAt!)} ms. Keep it on screen for as long as the reference does.`);
    if (p.extra) lines.push(`is still on screen at ${p.extra} times when the reference no longer or not yet shows it, first at ${ms(p.extraAt!)} ms. Take it away then.`);
    if (p.lateMs !== null) lines.push(`follows the right path ${late(p.lateMs)}. Move it ${fix(p.lateMs)}.`);
    else if (p.worst && !inPlace(p.worst.error)) {
      const w = p.worst, faults = [[w.dx, side(w.dx, "too far right", "too far left")], [w.dy, side(w.dy, "too low", "too high")], [w.dw, side(w.dw, "too wide", "too narrow")], [w.dh, side(w.dh, "too tall", "too short")]] as [number, string][];
      lines.push(`is ${faults.filter(([n]) => Math.abs(n) > 0.01).sort((a, b) => Math.abs(b[0]) - Math.abs(a[0])).slice(0, 2).map(([n, s]) => `${pct(n)} ${s}`).join(" and ")} at ${ms(w.t)} ms.`);
    }
  }
  return lines.length ? `${at}: ${lines.join(" ")}` : r.why === "place" ? "" : `${at}: ${r.why}`;
}
