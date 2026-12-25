/** How much of a piece is footage out of the reference, and what that footage shows that should have been made. Worked out here, never told by a model. */
import type { Measurement } from "@stash/maker/motion-studio/measurement";
import type { MotionStudioRegion, MotionStudioSlot, MotionStudioSpec } from "@stash/schema";
import { covered, placer, SEEN, type Placed } from "./placed";

type VideoSlot = Extract<MotionStudioSlot, { kind: "video" }>;
type Reference = Extract<VideoSlot["provenance"], { from: "reference" }>;
type Film = VideoSlot & { provenance: Reference };
/** The footage that is the reference's own pixels. A slot that is still empty shows nothing. */
const filmsOf = (spec: MotionStudioSpec) => new Map(spec.slots.flatMap((s): [string, Film][] => (s.kind === "video" && s.media && s.provenance.from === "reference" ? [[s.id, s as Film]] : [])));
const meet = (a: MotionStudioRegion, b: MotionStudioRegion): MotionStudioRegion => {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  return { x, y, width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x), height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y) };
};
const TIMES = 60, ACROSS = 64, DOWN = 36;
/**
 * The share of the piece, by area and time, that is footage cut from the reference: 0 to 1. All of a footage's area
 * counts, also where live parts lie over it. Pictures that stand still do not count: they are listed as reused.
 */
export function originalFootage(spec: MotionStudioSpec): number {
  const films = filmsOf(spec);
  if (!films.size) return 0;
  const placed = placer(spec);
  let filled = 0;
  for (let i = 0; i < TIMES; i++) {
    const now = placed(((i + 0.5) * spec.durationMs) / TIMES), by = new Map(now.map((p) => [p.part, p]));
    const boxes = now.flatMap((p) => {
      const film = p.slot === undefined ? undefined : films.get(p.slot);
      if (!film || p.opacity <= SEEN) return [];
      return [p.within.reduce((box, a) => (by.get(a)?.exact && spec.styles[a]?.overflow === "hidden" ? meet(box, by.get(a)!.box) : box), p.exact ? p.box : film.provenance.region)];
    });
    if (!boxes.length) continue;
    for (let row = 0; row < DOWN; row++) for (let col = 0; col < ACROSS; col++) {
      const x = (col + 0.5) / ACROSS, y = (row + 0.5) / DOWN;
      if (boxes.some((b) => x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height)) filled++;
    }
  }
  return Math.round((filled / (TIMES * ACROSS * DOWN)) * 1000) / 1000;
}

type Shot = Measurement["shots"][number];
type Part = Shot["parts"][number];
/** Type and the surfaces it stands on come first, so that a long list is cut off at the small shapes. */
const ORDER: Record<Part["kind"], number> = { surface: 0, card: 0, title: 1, text: 1, letter: 2, picture: 3, shape: 4 };
const NAMED = 10, LOOKS = 5, INSIDE = 0.6, SAME = 0.5;
/** A part is made of motion when it moves, comes or goes inside its shot, or is carried by one that does. Its own numbers alone can be all still. */
function movingIn(shot: Shot): (p: Part) => boolean {
  const by = new Map(shot.parts.map((p) => [p.id, p])), own = (p: Part) => p.moves.length > 0 || !!p.recolors?.length || !!p.letters?.length || p.visible.length !== 1 || p.startsBy !== "shot" || p.endsBy !== "shot";
  return (p) => { for (let at: Part | undefined = p, n = 0; at && n < 20; at = at.parent === null ? undefined : by.get(at.parent), n++) if (own(at)) return true; return false; };
}
/** Whether one of the parts that are there now can be this one. A box of words is often wider than the words. The page lays some parts out itself: of those only the box around them is known. */
const madeAs = (box: MotionStudioRegion, kind: Part["kind"], now: readonly Placed[], film: Placed) => now.some((p) => {
  if (p.part === film.part || film.within.includes(p.part) || p.opacity <= SEEN || covered(box, p.box) < SAME) return false;
  const type = kind === "text" || kind === "title" || kind === "letter";
  return p.exact ? p.box.width * p.box.height <= (p.words ? 8 : 4) * box.width * box.height : p.words === type;
});
/** The measured moving parts that are seen only in footage: no part of the piece stands where they are. */
function onlyFilmed(spec: MotionStudioSpec, m: Measurement): Part[] {
  const films = filmsOf(spec);
  if (!films.size) return [];
  const placed = placer(spec), at = new Map<number, Placed[]>(), out: Part[] = [];
  const now = (ms: number) => at.get(ms) ?? (at.set(ms, placed(ms)), at.get(ms)!);
  for (const shot of m.shots) {
    if (shot.kind === "footage") continue;
    const moving = movingIn(shot), filmed = new Set(shot.slots.map((s) => s.part));
    for (const part of shot.parts) {
      if (filmed.has(part.id) || !moving(part)) continue;
      let seen = 0, made = 0;
      for (const film of films.values()) {
        const { frameMs, region } = film.provenance, starts = film.startMs ?? 0, rate = film.rate ?? 1;
        const there = part.boxes.filter((b) => { const ms = starts + (b.t - frameMs) / rate; return b.opacity > SEEN && b.t >= frameMs && ms >= starts && ms < spec.durationMs && b.t < (film.provenance.endMs ?? Infinity) && covered({ x: b.x, y: b.y, width: b.w, height: b.h }, region) >= INSIDE; });
        for (let i = 0; i < Math.min(LOOKS, there.length); i++) {
          const b = there[Math.floor(((i + 0.5) * there.length) / Math.min(LOOKS, there.length))]!, parts = now(starts + (b.t - frameMs) / rate), on = parts.find((p) => p.slot === film.id && p.opacity > SEEN);
          if (!on) continue;
          const to = on.exact ? on.box : region, box = { x: to.x + ((b.x - region.x) / region.width) * to.width, y: to.y + ((b.y - region.y) / region.height) * to.height, width: (b.w / region.width) * to.width, height: (b.h / region.height) * to.height };
          seen++;
          if (madeAs(box, part.kind, parts, on)) made++;
        }
      }
      if (seen && made < seen / 2) out.push(part);
    }
  }
  const ids = new Set(out.map((p) => p.id));
  // The letters of a line that is named are part of it.
  return out.filter((p) => p.kind !== "letter" || p.parent === null || !ids.has(p.parent)).sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
}
const percent = (n: number) => `${Math.round(n * 100)}%`;
function called(p: Part): string {
  const big = p.boxes.reduce((a, b) => (b.w * b.h > a.w * a.h ? b : a)), from = Math.round(p.visible[0]?.startMs ?? big.t), to = Math.round(p.visible.at(-1)?.endMs ?? big.t);
  return `${p.id} (${p.kind}, ${from} to ${to} ms, about ${percent(big.w)} by ${percent(big.h)} of the frame at ${percent(big.x)}, ${percent(big.y)})`;
}
/** For the maker, on every hand-in. It stops nothing: some videos are all film. */
export function footageNotes(spec: MotionStudioSpec, m: Measurement | null): string[] {
  const left = m ? onlyFilmed(spec, m) : [];
  if (!left.length) return [];
  return [`${percent(originalFootage(spec))} of this piece, by area and time, is footage from the video, and these measured parts move in it without a part of your own: ${left.slice(0, NAMED).map(called).join("; ")}${left.length > NAMED ? `; and ${left.length - NAMED} more` : ""}. Footage is only for what a camera filmed, a 3D or character render, or a screen recording. Make type, interface, cards and shapes as parts with their own motion, and take the footage away where nothing filmed is left. If the footage behind them must stay, name them in its alreadyShows. If one of these belongs to the filmed picture itself, leave it and say so in the report.`];
}
