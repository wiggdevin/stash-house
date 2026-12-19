// @vitest-environment node
/**
 * W1-B1: the size a generation is made at. The level comes from the model's default, raised when the default is below
 * the frame; the pixel size is the level's long side at the chosen aspect; the mock returns the size it was asked for.
 * The chat's generation rule names the default model and level, and the estimate result carries no "generations left".
 */
import { describe, expect, it } from "vitest";
import { tempStore } from "./helpers";

tempStore("gen-frame-size");
const { HIGGSFIELD_TABLE, MOCK_TABLE, frameFit, normalizeChoice, pixelSize } = await import("@/agent-server/providers/options");
const { mockProvider } = await import("@/agent-server/providers/mock");
const { generationOptionsRule } = await import("@/agent-server/runner");
const { TOOL_HANDLERS, TOOL_DESCRIPTIONS } = await import("@stash/agent/tools");

const FRAME = { width: 1920, height: 1080 };

describe("level and aspect from the frame", () => {
  it("raises the mock's default 1k to 2k for a 1920 x 1080 frame: 16:9 at 2048 x 1152, no crop", () => {
    const c = normalizeChoice(MOCK_TABLE, "generate", { frame: FRAME, sourceCount: 0 });
    expect(c).toMatchObject({ model: "mock-image-1", resolution: "2k", aspect: "16:9" });
    expect(pixelSize(MOCK_TABLE, c)).toEqual({ width: 2048, height: 1152 });
    expect(frameFit(MOCK_TABLE, c, FRAME)).toEqual({ crop: false, smaller: false });
  });

  it("keeps a default that already covers the frame, and a level the user named even when it is smaller", () => {
    expect(normalizeChoice(HIGGSFIELD_TABLE, "generate", { frame: FRAME, sourceCount: 0 })).toMatchObject({ model: "nano_banana_2", resolution: "2k" });
    expect(normalizeChoice(HIGGSFIELD_TABLE, "generate", { model: "nano_banana_3", frame: FRAME, sourceCount: 0 })).toMatchObject({ resolution: "2k" });
    expect(normalizeChoice(HIGGSFIELD_TABLE, "generate", { model: "text2image_soul_v2", frame: FRAME, sourceCount: 0 })).toMatchObject({ quality: "2k", aspect: "16:9" });
    const named = normalizeChoice(MOCK_TABLE, "generate", { resolution: "1k", frame: FRAME, sourceCount: 0 });
    expect(named.resolution).toBe("1k");
    expect(frameFit(MOCK_TABLE, named, FRAME)).toEqual({ crop: false, smaller: true });
  });

  it("says crop when no aspect matches the frame, and smaller when no level reaches it", () => {
    const tall = { width: 1000, height: 1400 };
    expect(frameFit(MOCK_TABLE, normalizeChoice(MOCK_TABLE, "generate", { frame: tall, sourceCount: 0 }), tall)).toEqual({ crop: true, smaller: false });
    const huge = { width: 7000, height: 3000 };
    const c = normalizeChoice(MOCK_TABLE, "generate", { frame: huge, sourceCount: 0 });
    expect(c.resolution).toBe("4k");
    expect(frameFit(MOCK_TABLE, c, huge)).toMatchObject({ smaller: true });
  });
});

describe("mock provider", () => {
  it("returns the size it was asked for, past 1024", async () => {
    const r = await mockProvider.run({ mode: "generate", prompt: "x", choice: { model: "mock-image-1", resolution: "2k", quality: null, aspect: "16:9", sourceCount: 0 }, width: 2048, height: 1152, sourceFiles: [], signal: new AbortController().signal });
    expect([r.width, r.height]).toEqual([2048, 1152]);
  });
});

describe("rules by replacement", () => {
  it("the generation rule names the default model and level, not the lowest level", () => {
    const rule = generationOptionsRule();
    expect(rule).not.toMatch(/lowest level/);
    expect(rule).toMatch(/default model and level unless the user names one/);
  });

  it("estimate_generation tells the model to estimate each shot with its frameId, and returns no generations-left number", async () => {
    expect(TOOL_DESCRIPTIONS.estimate_generation).toMatch(/frameId/);
    const ctx = {
      config: { agentName: "chat", scope: { type: "library" }, context: { surface: "library" }, allowGeneration: false, maxGenerations: 4 },
      api: async () => Response.json({ estimate: { provider: "mock", model: "m", credits: 1, spentToday: 0, dailyCap: 20, allowed: true, reason: null, sendsMedia: [] } }),
      canvas: null,
      budget: { generations: 0, removals: 0 },
    };
    const text = (await TOOL_HANDLERS.estimate_generation(ctx as never, { mode: "generate", prompt: "x" } as never)) as string;
    expect(text).not.toMatch(/generationsLeft/);
  });
});
