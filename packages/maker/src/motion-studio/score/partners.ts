import type { MotionStudioSpec } from "@stash/schema";
import { forgetWords } from "../brand";
import type { MotionMarkup } from "../markup";

/** How a part of the old version was found in the new one: told by the caller, by its name, by the rename a rebrand does, or by its place in the markup. */
export type FoundBy = "given" | "name" | "rebrand" | "place";
export interface Partners {
  /** Old name to new name. */
  of: Map<string, { to: string; by: FoundBy }>;
  /** Parts with no partner, and no other part it could be. */
  lost: string[]; added: string[];
  /** Parts of the old version, and the parts of the new one they may be. Nothing tells which is which. */
  unsure: { before: string[]; after: string[] }[];
}
interface Side { spec: MotionStudioSpec; markup: MotionMarkup }

/** The new names a rebrand gives, worked out by the rebrand's own code from the old piece and the words that the new one shows. */
function renamedBy(a: MotionStudioSpec, b: MotionStudioSpec): Map<string, string> {
  if (a.slots.length !== b.slots.length || a.slots.some((s, i) => s.kind !== b.slots[i]!.kind)) return new Map();
  const now = structuredClone(a); if (b.brand) now.brand = structuredClone(b.brand);
  now.slots.forEach((s, i) => { const to = b.slots[i]!; if (s.kind === "text" && to.kind === "text") s.value = to.value; });
  return forgetWords(a, now);
}

/** Finds each part of one version in the other. It never looks at how the parts move: a difference there is what the check is for. */
export function partnersOf(a: Side, b: Side, given: Readonly<Record<string, string>> = {}): Partners {
  const of: Partners["of"] = new Map(), taken = new Set<string>(), lost: string[] = [], added: string[] = [], unsure: Partners["unsure"] = [];
  const pair = (from: string, to: string | undefined, by: FoundBy) => { if (to === undefined || of.has(from) || taken.has(to) || !a.markup.parts.has(from) || !b.markup.parts.has(to)) return; of.set(from, { to, by }); taken.add(to); };
  for (const [from, to] of Object.entries(given)) pair(from, to, "given");
  for (const id of a.markup.parts.keys()) pair(id, id, "name");
  if (of.size < a.markup.parts.size) for (const [from, to] of renamedBy(a.spec, b.spec)) pair(from, to, "rebrand");
  const inside = (m: MotionMarkup, p: string | null) => [...m.parts].filter(([, x]) => x.parent === p).map(([id]) => id);
  const all = (m: MotionMarkup, p: string): string[] => [p, ...inside(m, p).flatMap((q) => all(m, q))];
  const walk = (p: string | null, q: string | null) => {
    const A = inside(a.markup, p), B = inside(b.markup, q), left = A.filter((x) => !of.has(x)), right = B.filter((x) => !taken.has(x));
    // The same number of them, each between the same neighbours and of the same kind: then the place tells.
    const seat = (list: string[], x: string, known: (y: string) => string | undefined) => list.slice(0, list.indexOf(x)).flatMap((y) => known(y) ?? []).sort().join();
    const back = new Map([...of].map(([k, v]) => [v.to, k])), fits = left.length === right.length && left.every((x, i) => a.markup.parts.get(x)!.el.tag === b.markup.parts.get(right[i]!)!.el.tag && seat(A, x, (y) => (of.has(y) ? y : undefined)) === seat(B, right[i]!, (y) => back.get(y)));
    if (fits) left.forEach((x, i) => pair(x, right[i], "place"));
    else if (left.length && right.length) unsure.push({ before: left.flatMap((x) => all(a.markup, x)).filter((x) => !of.has(x)), after: right.flatMap((x) => all(b.markup, x)).filter((x) => !taken.has(x)) });
    else { lost.push(...left.flatMap((x) => all(a.markup, x)).filter((x) => !of.has(x))); added.push(...right.flatMap((x) => all(b.markup, x)).filter((x) => !taken.has(x))); }
    for (const x of A) { const to = of.get(x); if (to) walk(x, to.to); }
  };
  walk(null, null);
  return { of, lost, added, unsure };
}
