import { afterEach, describe, expect, it, vi } from "vitest";
import { run, seedsOr, yieldToWorker } from "./random-undo-sequences";

/**
 * Randomized change, undo, edit and put-back sequences on a board's saves, checked against an ordered model of row
 * instances, order changes and order (random-undo-sequences.ts). Seeds 1 to 80, and 500: the saves run of Devin's
 * review of 19e6b47 (blocker 1). RAND_SEEDS and RAND_STEPS run other seeds (sweeps by hand).
 */
const SEEDS = seedsOr([...Array.from({ length: 80 }, (_, i) => [i + 1, 100] as const), [500, 100]]);

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("randomized undo sequences", () => {
  it(`saves: change, undo, a person's edits and put-backs keep row instances, order and the model's checks (${SEEDS.length} seeds)`, async () => {
    for (const [seed, steps] of SEEDS) { run("saves", seed, steps); await yieldToWorker(); }
    expect(true).toBe(true);
  }, 600_000);
});
