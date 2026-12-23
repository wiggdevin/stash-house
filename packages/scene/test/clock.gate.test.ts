// The acceptance gate for the show's one clock: random shows whose every event sits within a fraction of a
// millisecond of a frame, of the show's end or of another event, planned for export and checked against the evaluator.
//
// A player joins the package's samples by a line. Clip motion is blended in and out at its edges and root keys are
// eased, so no continuous motion here is a line between samples; the oracle is split instead:
//   1. every sample the plan writes is the evaluator's value at the sample's own time, exactly;
//   2. at every tick near an event, visibility as a player joins the samples is the evaluator's, except inside a
//      one-tick hold window (the two samples written either side of a jump);
//   3. wherever the evaluator jumps (its two sides differ), the plan has a one-tick hold window there;
//   4. the read-back the plan expects verifies, and so does a package built from the plan's own samples joined.
// Seeded: a failure prints the seed and what broke. STASH_GATE_SEEDS sets how many shows (default 120).
import { describe, expect, it } from "vitest";
import { checkShow, showOf } from "./fixtures/clock.ts";

const SEEDS = Number(process.env.STASH_GATE_SEEDS ?? 120);
/** Shows per test: each is its own test, and the worker is let go between shows, so a slow machine is never stalled. */
const CHUNK = 20;
const chunks = Array.from({ length: Math.ceil(SEEDS / CHUNK) }, (_, k) => [k * CHUNK + 1, Math.min(SEEDS, (k + 1) * CHUNK)] as const);

describe("one clock for every event (acceptance gate)", () => {
  it.each(chunks)("plans random shows %i to %i with events a fraction of a millisecond apart exactly as the evaluator plays them", async (from, to) => {
    const failed: string[] = [], tally: Record<string, number> = {};
    for (let seed = from; seed <= to; seed++) {
      const f = checkShow(showOf(seed));
      for (const c of new Set(f.map((x) => x.cause))) tally[c] = (tally[c] ?? 0) + 1;
      if (f.length) failed.push(`seed ${seed}: ${f.slice(0, 3).map((x) => `[${x.cause}] ${x.what}`).join("; ")}`);
      await new Promise((r) => setImmediate(r));
    }
    expect(failed, `shows failing, by kind: ${JSON.stringify(tally)}\n${failed.join("\n")}`).toEqual([]);
  }, 120_000);
});
