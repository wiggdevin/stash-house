import { afterEach, describe, expect, it, vi } from "vitest";
import { run, seedsOr, yieldToWorker } from "./random-undo-sequences";

/**
 * Randomized change, undo, edit and put-back sequences on a canvas's picks, checked against an ordered model of row
 * instances, order changes and order (random-undo-sequences.ts). Seeds 1 to 80, and 272: picks at 100 steps failed at
 * step 52 on 3955844 (Devin's review, blocker 1). The saves and the richer pick runs have files of their own, so the
 * three run side by side. RAND_SEEDS and RAND_STEPS run other seeds (sweeps by hand).
 */
const SEEDS = seedsOr([...Array.from({ length: 80 }, (_, i) => [i + 1, 100] as const), [272, 100]]);

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("randomized undo sequences", () => {
  it(`picks: change, undo, a person's edits and put-backs keep row instances, order and the model's checks (${SEEDS.length} seeds)`, async () => {
    for (const [seed, steps] of SEEDS) { run("picks", seed, steps); await yieldToWorker(); }
    expect(true).toBe(true);
  }, 600_000);
});
