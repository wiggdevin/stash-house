/** Checks a speed figure against its limit on a machine that is also doing other work. A first figure within the limit is
 *  the answer, as in a plain check. After a miss, IN_A_ROW figures running must be within it, so a slowdown that comes and
 *  goes cannot pass on one lucky figure; the slowest of those is the answer. If that never happens in TRIES further
 *  figures, the answer is the first miss. A machine busy throughout can still fail a sound listing. */
export const IN_A_ROW = 3, TRIES = 12;
export async function steadyWithin(limit: number, measure: () => number, waitMs = 1000): Promise<number> {
  const first = measure();
  if (first <= limit) return first;
  const seen = [first];
  let row: number[] = [];
  for (let i = 0; i < TRIES && row.length < IN_A_ROW; i++) {
    await new Promise((r) => setTimeout(r, waitMs));
    const ms = measure();
    seen.push(ms);
    row = ms <= limit ? [...row, ms] : [];
  }
  console.log(`over ${limit.toFixed(1)} ms, measured again: ${seen.map((ms) => ms.toFixed(1)).join(", ")} ms`);
  return row.length === IN_A_ROW ? Math.max(...row) : first;
}
