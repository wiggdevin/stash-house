// @vitest-environment node
/**
 * Audit 2026-12-15 wave 3, agent server: a stored gpt-6.2-sol session resumes on Astra, and the model list says Claude
 * is not available when USER is unset (runChat refuses it then). No library, no CLI is run.
 */
import { afterEach, describe, expect, it } from "vitest";
import { tempStore } from "./helpers";

tempStore("audit3-agent-server");
const { sessionProvider } = await import("@/agent-server/runner");
const { runnerAvailability } = await import("@/agent-server/models");
const { agentServerConfig } = await import("@/agent-server/config");

describe("sessionProvider", () => {
  it("reads a retired gpt-6.2-sol session as GPT (Astra), so it resumes", () => {
    expect(sessionProvider("gpt-6.2-sol")).toBe("gpt");
    expect(sessionProvider("gpt-6.3-astra")).toBe("gpt");
    expect(sessionProvider("claude-sonnet-5-5")).toBe("claude");
    expect(sessionProvider(null)).toBe("claude");
    expect(sessionProvider("not-a-model")).toBeNull();
  });
});

describe("runnerAvailability for the Claude CLI", () => {
  const user = process.env.USER;
  afterEach(() => {
    if (user === undefined) delete process.env.USER;
    else process.env.USER = user;
  });
  it("is unavailable, with runChat's reason, when USER is unset or blank", () => {
    const cfg = { ...agentServerConfig(), claudeBin: process.execPath };
    process.env.USER = "someone";
    expect(runnerAvailability("claude-cli", cfg)).toEqual({ available: true, reason: null });
    for (const v of [undefined, "  "]) {
      if (v === undefined) delete process.env.USER;
      else process.env.USER = v;
      expect(runnerAvailability("claude-cli", cfg)).toEqual({ available: false, reason: "The Claude CLI needs USER to find its login. Set that server environment variable and restart." });
    }
  });
});

describe("canvas digest cut note and frame layers get_canvas does not list (audit 2026-12-15, wave 3)", async () => {
  const { canvasEntries, digestCutNote } = await import("@/agent-server/inspiration");
  const { addLayer, createCanvasDoc, createFrame } = await import("@stash/doc");
  const layers = (doc: ReturnType<typeof createCanvasDoc>, frameId: string, n: number, tag: string) => {
    for (let i = 0; i < n; i++)
      addLayer(doc, { frameId, itemId: `${tag}${i}`, itemKind: "image", media: { root: "store", path: `syn/${i}.jpg` }, mediaKind: "image", x: i, y: 0, width: 80, height: 80, fit: "contain", name: `L ${i}` }, "local-user");
  };

  it("marks layers past a frame's first 40, and every layer of a frame older than the latest 50, as unlisted", () => {
    const doc = createCanvasDoc();
    const first = createFrame(doc, { makeType: "board" as never, presetId: "board-free", x: 0, y: 0 }, "local-user");
    layers(doc, first, 45, "a");
    for (let f = 0; f < 50; f++) layers(doc, createFrame(doc, { makeType: "board" as never, presetId: "board-free", x: 0, y: 1000 * (f + 1) }, "local-user"), 1, `f${f}_`);
    const entries = canvasEntries(doc);
    expect(entries.filter((e) => e.unlisted).map((e) => e.itemId)).toEqual(Array.from({ length: 45 }, (_, i) => `a${i}`));
    const one = createCanvasDoc();
    layers(one, createFrame(one, { makeType: "board" as never, presetId: "board-free", x: 0, y: 0 }, "local-user"), 45, "b");
    expect(canvasEntries(one).filter((e) => e.unlisted).map((e) => e.itemId)).toEqual(["b40", "b41", "b42", "b43", "b44"]);
  });

  it("does not send the model to get_canvas for items it cannot list", () => {
    const all = digestCutNote("canvas", 40, 45, { canvasTotal: 45, unlistedOmitted: 5 });
    expect(all).not.toMatch(/call get_canvas/);
    expect(all).toContain("the remaining 5 are frame layers past what get_canvas lists (40 layers per frame, the latest 50 frames) and cannot be listed");
    const some = digestCutNote("canvas", 30, 45, { canvasTotal: 45, unlistedOmitted: 5 });
    expect(some).toContain("call get_canvas to read the rest; 5 of them are frame layers past what get_canvas lists");
    expect(digestCutNote("canvas", 30, 45, { canvasTotal: 45 })).toBe(" The digest shows 30 of 45 (15 more not listed here; the canvas does not end at 30 — call get_canvas to read the rest).");
  });
});
