import { afterEach, describe, expect, it, vi } from "vitest";
import { run, yieldToWorker } from "./random-undo-sequences";

/**
 * Randomized change, undo, edit and put-back sequences on a canvas's picks, checked against a model of row instances
 * and order (random-undo-sequences.ts). Seeds 1 to 80, and 272: picks at 100 steps failed at step 52 on 3955844
 * (Devin's review, blocker 1). The saves and the richer pick runs have files of their own, so the three run side by side.
 */
const SEEDS = [...Array.from({ length: 80 }, (_, i) => i + 1), 272];

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("randomized undo sequences", () => {
  it(`picks: change, undo, a person's edits and put-backs keep row instances, positions and undo history (${SEEDS.length} seeds, 100 steps)`, async () => {
    for (const seed of SEEDS) { run("picks", seed, 100); await yieldToWorker(); }
    expect(true).toBe(true);
  }, 600_000);
});
