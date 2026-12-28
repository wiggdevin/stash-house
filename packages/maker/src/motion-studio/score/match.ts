import { withinLimits } from "./boxes";
import type { BoxLimits, BoxSample } from "./manifest";
import { gather, pairParts, TOGETHER, type Wanted } from "./pair";
import type { ReadPart, ScorePlan } from "./plan";

/** One measured part of the reference and what the same measuring found of it in the render. */
export interface Match { key: string; kind: string | undefined; /** Measured parts of the render. Empty when none follows it. */ ids: string[]; got: BoxSample[]; /** Times at which either of the two could not be read. */ limits: BoxLimits; cost: number; doubt?: string }
/** Less than this share of a part's own readable frames left, and its boxes prove little. */
const ENOUGH = 0.5;

const join = (a: BoxLimits, b: BoxLimits): BoxLimits => { const unread = [...(a.unread ?? []), ...(b.unread ?? [])].sort((x, y) => x.startMs - y.startMs), out: typeof unread = []; for (const u of unread) { const l = out.at(-1); if (l && u.startMs <= l.endMs) l.endMs = Math.max(l.endMs, u.endMs); else out.push({ ...u }); } return { ...(a.window ? { window: a.window } : {}), ...(out.length ? { unread: out } : {}) }; };

/**
 * Finds each measured part of the reference in the measured render, shot by shot. Both sides come from the same measuring,
 * so what it cannot see it cannot see in either, and a copy pairs without a rest. Where the two were cut into pieces
 * differently the pieces are put together, and the pair is marked as a guess.
 */
export function matchParts(plan: ScorePlan, render: readonly ReadPart[], frameMs: number): { matches: Match[]; extra: ReadPart[] } {
  const matches: Match[] = [], taken = new Set<string>(), byId = new Map(render.map((r) => [r.id, r])), shots = plan.manifest.shots ?? [];
  for (const s of shots) {
    const wanted: (Wanted & { kind: string | undefined })[] = plan.manifest.parts.flatMap((p) => { const key = `${s.id}/${p.name}`, boxes = plan.boxes.reference[key]; return p.shot === s.id && p.method === "box" && boxes ? [{ key, boxes, limits: plan.boxes.limits[key], kind: p.kind }] : []; }); if (!wanted.length) continue;
    const got: Record<string, BoxSample[]> = {}; for (const r of render) { const v = r.boxes.filter((b) => b.t >= s.startMs - frameMs / 2 && b.t < s.endMs - frameMs / 2); if (v.length) got[r.id] = v; }
    const readable = Object.fromEntries(Object.entries(got).map(([id, v]) => [id, withinLimits(v, byId.get(id)!.limits)]).filter(([, v]) => v!.length)) as Record<string, BoxSample[]>, together = gather(wanted, readable, frameMs);
    const fits = pairParts({ wanted, got: { ...readable, ...together }, frameMs });
    for (const [i, f] of fits.entries()) {
      const w = wanted[i]!, ids = f.id === null ? [] : f.id.split(TOGETHER), limits = ids.reduce((l, id) => join(l, byId.get(id)!.limits), w.limits ?? {}); for (const id of ids) taken.add(id);
      const own = withinLimits(w.boxes, w.limits).length, left = withinLimits(w.boxes, limits).length;
      const doubt = !ids.length ? "the picture is right there, but the measuring of the render has no part that follows it" : ids.length > 1 ? "the measuring cut it into other pieces in the render" : left < Math.max(4, own * ENOUGH) ? "in the render it could be read for only a small part of the time" : undefined;
      matches.push({ key: f.key, kind: w.kind, ids, got: ids.length > 1 ? together[f.id!]! : ids.length ? got[f.id!]! : [], limits: left ? limits : w.limits ?? {}, cost: f.cost, ...(doubt ? { doubt } : {}) });
    }
  }
  return { matches, extra: render.filter((r) => !taken.has(r.id)) };
}
