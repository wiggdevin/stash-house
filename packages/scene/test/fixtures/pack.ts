// The reader's packed form of a plain Readback (as readback_usd.py writes it): a description and its numbers as
// little-endian 32-bit floats. Per member, every time code is pos 3, rot 4, scale 3, hidden 1, then every asked joint
// in the query's order with 7 numbers (16 for a member whose joints change size); then its drawn corners per shape frame.
import type { Readback, ReadbackQuery } from "../../src/export/index.ts";

export function packReadback(rb: Readback, q: ReadbackQuery): { head: Record<string, unknown>; data: Float32Array } {
  const out: number[] = [];
  const sized = new Set(q.sized ?? []);
  const members: Record<string, unknown> = {};
  for (const [key, m] of Object.entries(rb.members)) {
    const names = q.members[key] ?? [], width = sized.has(key) ? 16 : 7;
    const times = (codes: readonly number[], at: Record<string, Readback["members"][string]["frames"][string]>) => {
      const start = out.length;
      for (const c of codes) {
        const f = at[String(c)]!;
        out.push(...f.pos, ...f.rot, ...f.scale, f.hidden);
        for (const n of names) { const j = f.joints[n] ?? []; for (let k = 0; k < width; k++) out.push(j[k] ?? 0); }
      }
      return start;
    };
    const frames = times(q.frames, m.frames), between = times(q.between ?? [], m.between);
    const points = q.shapeFrames.map((f) => { const ps = m.points[String(f)] ?? [], o = out.length; for (const p of ps) out.push(...p); return [o, ps.length]; });
    const { shapes, points: _p, frames: _f, between: _b, ...rest } = m;
    members[key] = { ...rest, shapes: q.shapeFrames.map((f) => shapes[String(f)] ?? null), packed: { width, joints: names, frames, between, points } };
  }
  return { head: { meta: rb.meta, members, floats: out.length }, data: Float32Array.from(out) };
}
