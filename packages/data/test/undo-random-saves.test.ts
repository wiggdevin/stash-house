import { afterEach, describe, expect, it, vi } from "vitest";
import { run, yieldToWorker } from "./random-undo-sequences";

/** Randomized change, undo, edit and put-back sequences on a board's saves, checked against a model of row instances and order (random-undo-sequences.ts). */
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("randomized undo sequences", () => {
  it("saves: change, undo, a person's edits and put-backs keep row instances, positions and undo history (80 seeds, 100 steps)", async () => {
    for (let seed = 1; seed <= 80; seed++) { run("saves", seed, 100); await yieldToWorker(); }
    expect(true).toBe(true);
  }, 600_000);
});
