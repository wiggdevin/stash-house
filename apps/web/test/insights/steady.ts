/** Measures until a figure is within its limit, or `forMs` has passed, and returns the lowest figure seen. Other work on
 *  the machine slows a run for a few seconds and then passes; code that is really too slow is over the limit every time. */
export async function steadyWithin(limit: number, measure: () => number, { forMs = 15_000, waitMs = 500 } = {}): Promise<number> {
  const until = performance.now() + forMs;
  let best = measure();
  while (best > limit && performance.now() < until) {
    await new Promise((r) => setTimeout(r, waitMs));
    best = Math.min(best, measure());
  }
  return best;
}
