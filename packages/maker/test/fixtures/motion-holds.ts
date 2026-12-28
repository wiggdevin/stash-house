// What a visitor can hold on a piece, and a plain model of what the piece should then show. The player is compared with it.
import type { MotionStudioSpec } from "@stash/schema";

export const KINDS = ["owned", "shared", "chained", "looping"] as const;
export type Kind = (typeof KINDS)[number];
type Held = { id: string; trigger: "hover" | "press"; part: string; from: number; to: number; clock: string };
const source = { status: "estimated" as const };
/** Where the knob is at each time: every state has a place of its own. */
const APART = [[1000, 0], [1200, 20], [1300, 30], [1400, 50], [1500, 60], [1600, 80], [1700, 90], [1800, 110], [1900, 120], [2000, 140]] as const, CHAIN = [[1000, 0], [1200, 20], [1400, 40], [1600, 60], [1800, 80], [2000, 100]] as const;

/** A card with a hover and a press and, in it, a button with both. Beside it a part with a press. */
export function holds(kind: Kind) {
  const places: readonly (readonly [number, number])[] = kind === "chained" ? CHAIN : APART, own = kind === "owned", box = (left: number, top: number, width: number, height: number) => ({ position: "absolute" as const, left, top, width, height, background: "#2563eb" });
  const t = kind === "chained" ? [[1000, 1200], [1200, 1400], [1400, 1600], [1600, 1800], [1800, 2000]] : [[1000, 1200], [1300, 1400], [1500, 1600], [1700, 1800], [1900, 2000]];
  const held: Held[] = ([["over", "hover", "card"], ["near", "hover", "btn"], ["push", "press", "btn"], ["lean", "press", "lone"], ["grip", "press", "card"]] as const).map(([id, trigger, part], i) => ({ id, trigger, part, from: t[i]![0]!, to: t[i]![1]!, clock: own && id === "lean" ? "mark" : "knob" }));
  const spec: MotionStudioSpec = {
    version: 2, title: "Holds", width: 400, height: 300, durationMs: 3000, background: "#ffffff",
    html: '<div data-part="card" role="group" aria-label="Card"><button data-part="btn" aria-label="Push"></button></div><div data-part="lone" aria-label="Lean"></div><div data-part="knob"></div><div data-part="mark"></div>',
    styles: { card: box(10, 10, 180, 180), btn: box(60, 60, 60, 60), lone: box(220, 10, 100, 100), knob: { ...box(10, 220, 10, 10), pointerEvents: "none" }, mark: { ...box(10, 250, 10, 10), pointerEvents: "none" } }, fit: {},
    tracks: [
      { id: "knob-x", target: { part: "knob" }, prop: "x", source, keys: places.filter(([at]) => !own || at < 1700 || at > 1800).map(([at, v], i) => ({ t: at, v, ease: kind !== "chained" && i % 2 === 0 ? ("hold" as const) : ("linear" as const) })) },
      ...(own ? [{ id: "mark-x", target: { part: "mark" }, prop: "x" as const, source, keys: [{ t: 1700, v: 90 }, { t: 1800, v: 110, ease: "linear" as const }] }] : []),
    ],
    offsets: {}, slots: [], markers: [...new Set([...t.flat(), 1100])].map((at) => ({ id: `m${at}`, t: at, label: `At ${at}` })),
    interactions: [...(kind === "looping" ? [{ id: "loop", trigger: "loop" as const, from: "m1000", to: "m1100" }] : []), ...held.map(({ id, trigger, part, from, to, clock }) => ({ id, trigger, part, from: `m${from}`, to: `m${to}`, ...(own && { owns: [clock] }) }))],
    report: { recreated: ["The card"], reused: [], notRecreated: [], confidence: "high" }, stillAt: "m1000",
  };
  return { spec, held, places: new Map<number, number>(places), rests: own ? { knob: 0, mark: 90 } : null };
}

/** Numbers that a seed always gives again. */
export const seeded = (seed: number) => { let n = (seed * 2654435761) >>> 0 || 1; return (below: number) => { n ^= n << 13; n >>>= 0; n ^= n >>> 17; n ^= n << 5; n >>>= 0; return n % below; }; };

/**
 * What should show, from plain facts. Of the interactions of a clock the one shown is the newest that is held, but a hover
 * goes under a press on the same part or inside it, as a hand that comes back to a button it holds down must not hide the press.
 * Of parts in each other that one event takes, the inner one is on top.
 * With nothing held a clock of its own is at rest, and the playhead of the piece where the first one began.
 */
export function model({ held, places, rests }: ReturnType<typeof holds>) {
  const facts = new Map(held.map((i) => [i.id, new Set<string>()])), is = (i: Held) => facts.get(i.id)!.size > 0;
  let order: Held[] = [], loops = false; const first = new Map<string, Held>();
  const of = (clock: string) => order.filter((i) => i.clock === clock), forget = () => { order = order.filter(is); };
  return {
    held,
    take(trigger: Held["trigger"], parts: readonly string[], by: string) {
      const hit = held.filter((i) => i.trigger === trigger && parts.includes(i.part)).sort((a, b) => parts.indexOf(b.part) - parts.indexOf(a.part));
      for (const i of hit) {
        const was = is(i); facts.get(i.id)!.add(by); if (was) continue;
        if (!of(i.clock).length) first.set(i.clock, i);
        const press = trigger === "hover" ? order.findIndex((o) => o.trigger === "press" && o.clock === i.clock && (o.part === i.part || (i.part === "card" && o.part === "btn"))) : -1;
        order.splice(press < 0 ? order.length : press, 0, i);
      }
    },
    drop(test: (i: Held, by: string) => boolean) { for (const i of held) for (const by of [...facts.get(i.id)!]) if (test(i, by)) facts.get(i.id)!.delete(by); forget(); },
    /** The player starts over with what is held. */
    again() { first.clear(); for (const i of [...order].reverse()) first.set(i.clock, i); },
    /** Where the part that shows a clock should be. Null: in the loop. */
    want(clock: string): number | null {
      const i = of(clock).at(-1); if (i) return places.get(i.to)!;
      if (rests) return rests[clock as "knob" | "mark"];
      const from = first.get(clock)?.from ?? 1000; return loops && from === 1000 ? null : places.get(from)!;
    },
    loops(on: boolean) { loops = on; },
    says: () => held.filter(is).map((i) => `${i.id}(${[...facts.get(i.id)!].join(",")})`).join(" ") || "nothing",
  };
}
