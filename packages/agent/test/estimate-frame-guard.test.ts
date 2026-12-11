/**
 * An estimate with no frameId is refused while frames here can take the picture (finding 2026-12-11: a thread resumed
 * from before frameId existed repeated its old calls, so eight pictures were priced loose and square beside the shots).
 */
import { addLayer, createCanvasDoc, createFrame, setLocked } from "@stash/doc";
import { describe, expect, it } from "vitest";
import type * as Y from "yjs";
import { readConfig } from "../src/config";
import { TOOL_HANDLERS as H, UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

const MAKE = "m_" + "a".repeat(32);
const SITE = "m_" + "b".repeat(32);
const ME = "agent:chat" as const;
const OTHER = "agent:chat.other" as const;

function makeCtx(doc: Y.Doc, selected: string[] = [], scope: unknown = { type: "canvas", canvasId: "main" }) {
  const bodies: any[] = [];
  const ctx: ToolContext = {
    config: readConfig({
      STASH_API: "http://127.0.0.1:5340/api",
      STASH_SYNC: "ws://127.0.0.1:5341",
      STASH_AGENT_NAME: "chat",
      STASH_AGENT_SCOPE: JSON.stringify(scope),
      STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: selected, itemIds: [] }),
      STASH_AGENT_RUN: "r_" + "c".repeat(32),
    }),
    canvas: doc,
    budget: { generations: 0, removals: 0 },
    jobs: new Set(),
    async api(_path, init) {
      bodies.push(JSON.parse(String(init!.body)));
      return new Response(JSON.stringify({ estimate: { credits: 2, allowed: true, spentToday: 0, dailyCap: 20 } }), { status: 200, headers: { "content-type": "application/json" } });
    },
  };
  return { ctx, bodies };
}

function shot(doc: Y.Doc, name: string, page: number, origin: typeof ME | typeof OTHER = ME) {
  return createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", name, x: page * 2000, y: 0, page, makeId: MAKE }, origin);
}

describe("estimate_generation without a frameId", () => {
  it("is refused with the shot ids while this agent's storyboard shots are on the canvas, every time", async () => {
    const doc = createCanvasDoc();
    const a = shot(doc, "Shot 1", 0);
    const b = shot(doc, "Shot 2", 1);
    const { ctx, bodies } = makeCtx(doc);
    for (let i = 0; i < 2; i++) {
      const err = await H.estimate_generation(ctx, { mode: "generate", prompt: "Shot 1. alley" }).then(() => null, (e: Error) => e.message);
      expect(err).toContain(UNTRUSTED_PREFIX);
      expect(JSON.parse(err!.slice(err!.indexOf("\n") + 1))).toEqual([{ frameId: a, name: "Shot 1" }, { frameId: b, name: "Shot 2" }]);
      expect(err).toMatch(/frameId/);
    }
    expect(bodies).toEqual([]);
  });

  it("goes through with a frameId, and with loose: true as a loose picture", async () => {
    const doc = createCanvasDoc();
    const a = shot(doc, "Shot 1", 0);
    const { ctx, bodies } = makeCtx(doc);
    await H.estimate_generation(ctx, { mode: "generate", prompt: "p", frameId: a });
    await H.estimate_generation(ctx, { mode: "generate", prompt: "p", loose: true });
    expect(bodies[0].canvas).toEqual({ canvasId: "main", frameId: a });
    expect(bodies[1].canvas.frameId).toBeUndefined();
    expect(bodies[1].loose).toBeUndefined();
  });

  it("does not count another agent's shots, a locked shot or this agent's site frame", async () => {
    const doc = createCanvasDoc();
    shot(doc, "Theirs", 0, OTHER);
    setLocked(doc, [shot(doc, "Locked", 1)], true, ME);
    createFrame(doc, { makeType: "site", name: "Site", width: 1440, height: 900, x: 9000, y: 0, makeId: SITE }, ME);
    const { ctx, bodies } = makeCtx(doc);
    await H.estimate_generation(ctx, { mode: "generate", prompt: "p" });
    expect(bodies).toHaveLength(1);
  });

  it("does not list a frame the server refuses: a selected site frame with no make, a shot whose still is locked", async () => {
    const doc = createCanvasDoc();
    const site = createFrame(doc, { makeType: "site", name: "Site", width: 1440, height: 900, x: 9000, y: 0 }, ME);
    const s = shot(doc, "Shot 1", 0);
    const still = addLayer(doc, { frameId: s, itemId: "it_a", itemKind: "image", part: null, media: { root: "store", path: "it_a/r.png" }, mediaKind: "image", x: 0, y: 0, width: 1920, height: 1080, name: "sb.still" }, ME);
    setLocked(doc, [still], true, ME);
    const { ctx, bodies } = makeCtx(doc, [site, s]);
    await H.estimate_generation(ctx, { mode: "generate", prompt: "p" });
    expect(bodies).toHaveLength(1);
  });

  it("counts a selected shot another agent made and a selected frame with no make", async () => {
    const doc = createCanvasDoc();
    const theirs = shot(doc, "Theirs", 0, OTHER);
    const plain = createFrame(doc, { makeType: "board", name: "Plain", width: 800, height: 800, x: 9000, y: 0 }, OTHER);
    const { ctx, bodies } = makeCtx(doc, [theirs, plain]);
    const err = await H.estimate_generation(ctx, { mode: "generate", prompt: "p" }).then(() => null, (e: Error) => e.message);
    expect(err).toContain(theirs);
    expect(err).toContain(plain);
    expect(bodies).toEqual([]);
  });

  it("an unselected frame with no make and a library conversation are not held", async () => {
    const doc = createCanvasDoc();
    createFrame(doc, { makeType: "board", name: "Plain", width: 800, height: 800, x: 0, y: 0 }, ME);
    const canvas = makeCtx(doc);
    await H.estimate_generation(canvas.ctx, { mode: "generate", prompt: "p" });
    expect(canvas.bodies).toHaveLength(1);
    const lib = makeCtx(doc, [], { type: "library" });
    await H.estimate_generation(lib.ctx, { mode: "generate", prompt: "p" });
    expect(lib.bodies[0].canvas).toBeUndefined();
  });
});
