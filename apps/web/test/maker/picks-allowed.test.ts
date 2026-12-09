// @vitest-environment node
import { fixtureScope, sharedFixtureStore } from "../fixture-store";
/** Tray picks widen the run's allowed sources only by items that exist (maker layer seam in agent-server). */
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { tempStore } from "../agent/server/helpers";

const dir = tempStore("maker-picks");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const { buildInspiration } = await import("@/agent-server/inspiration");
const { listItems } = await import("@/library/server/catalog");

describe("picks in the allowed set", () => {
  it("adds resolvable pick ids and drops unknown ones", async () => {
    const real = listItems({ limit: 1 }, sharedFixtureStore()).items[0]!.id;
    const req = {
      scope: { type: "library" as const },
      message: "make an ad",
      context: { surface: "library" as const, selectedNodeIds: [], itemIds: [], picks: [{ itemId: real, role: "background" as const }, { itemId: "nope_404", role: "component" as const }] },
    };
    const r = await buildInspiration(fixtureScope(), req as never, { agentOrigin: "agent:chat.x", readCanvas: async () => [] });
    expect(r.allowed.has(real)).toBe(true);
    expect(r.allowed.has("nope_404")).toBe(false);
  });
});
