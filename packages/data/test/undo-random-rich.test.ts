import { afterEach, describe, expect, it, vi } from "vitest";
import { run, yieldToWorker } from "./random-undo-sequences";

/**
 * Randomized pick sequences with role edits (the agent's and a person's), a pick the agent removes and adds again in
 * one change, and one canvas in three starting from older data (tied `ord`s, no identity or arrival records),
 * checked against a model of row instances and order (random-undo-sequences.ts).
 */
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("randomized undo sequences", () => {
  it("picks, with role edits, a pick removed and added again in one change, and older data (80 seeds, 100 steps)", async () => {
    for (let seed = 1001; seed <= 1080; seed++) { run("picks", seed, 100, true); await yieldToWorker(); }
    expect(true).toBe(true);
  }, 600_000);
});
