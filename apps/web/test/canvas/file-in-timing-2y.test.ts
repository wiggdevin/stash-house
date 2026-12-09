import { describe, expect, it } from "vitest";
import {
  FILE_IN_ARRIVE_AT,
  FILE_IN_ARRIVE_MS,
  FILE_IN_GHOST_FADE_MS,
  FILE_IN_MS,
  FLY_MS,
} from "../../src/agent-ui/dock/fileIn";

// design/2y WARN 6: the ghost and the node must crossfade at arrival, never both opaque.
describe("file-in timing", () => {
  it("starts the crossfade only once the ghost is nearly home", () => {
    expect(FILE_IN_ARRIVE_AT).toBeGreaterThanOrEqual(0.97);
    expect(FILE_IN_ARRIVE_MS).toBeGreaterThan(250);
  });

  it("ends the ghost before the spring's slow tail", () => {
    expect(FILE_IN_MS).toBe(FILE_IN_ARRIVE_MS + FILE_IN_GHOST_FADE_MS);
    expect(FILE_IN_MS).toBeLessThan(FLY_MS);
    expect(FILE_IN_MS).toBeLessThan(550);
  });
});
