import { afterEach, describe, expect, it, vi } from "vitest";
import { run, seedsOr, yieldToWorker } from "./random-undo-sequences";

/**
 * Randomized pick sequences with role edits (the agent's and a person's), a pick the agent removes and adds again in
 * one change, and one canvas in three starting from older data (tied `ord`s, no instance records or position log),
 * checked against an ordered model of row instances, order changes and order (random-undo-sequences.ts). Seeds 1001
 * to 1080 at 100 steps, and 179 and 198 at 150 steps, which reached the 24-pick limit on 19e6b47 (Devin's review).
 * RAND_SEEDS and RAND_STEPS run other seeds (sweeps by hand).
 */
const SEEDS = seedsOr([...Array.from({ length: 80 }, (_, i) => [i + 1001, 100] as const), [179, 150], [198, 150]]);

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("randomized undo sequences", () => {
  it(`picks, with role edits, a pick removed and added again in one change, and older data (${SEEDS.length} seeds)`, async () => {
    for (const [seed, steps] of SEEDS) { run("picks", seed, steps, true); await yieldToWorker(); }
    expect(true).toBe(true);
  }, 600_000);
});
