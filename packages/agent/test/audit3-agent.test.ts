/**
 * Audit 2026-12-15, wave 3 (low and plausible findings in packages/agent). Real Y docs, a stubbed loopback API; no
 * model, no network, no library.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { addText, agentCreateSection, createCanvasDoc, createFrame, frameChildren, getFrame, listFrames, moveBy, ops, PLACEMENT_GAP, setFrameMake, setLocked } from "@stash/doc";
import { APP_MAKER_TOOL_INPUTS, MOTION_MAKER_TOOL_INPUTS, SITE_REVIEW_VIEWS, STORYBOARD_MAKER_TOOL_INPUTS } from "@stash/schema";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { readConfig } from "../src/config";
import { buildServer } from "../src/mcp-main";
import { MAX_VIEW_CALLS, TOOL_HANDLERS as H, UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

const MAKE = "m_" + "a".repeat(32);
const ME = "agent:chat" as const;
const base = {
  STASH_API: "http://127.0.0.1:5340/api",
  STASH_SYNC: "ws://127.0.0.1:5341",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
};
interface Call {
  path: string;
  method: string;
  body: any;
}
type Route = (c: Call) => [number, unknown];

function makeCtx(routes: Record<string, Route> = {}, opts: { canvas?: Y.Doc; selected?: string[]; onApi?: (c: Call) => void } = {}) {
  const calls: Call[] = [];
  const ctx: ToolContext = {
    config: readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: opts.selected ?? [], itemIds: [] }) }),
    canvas: opts.canvas ?? createCanvasDoc(),
    budget: { generations: 0, removals: 0, views: 0 },
    jobs: new Set(),
    async api(path, init) {
      const method = init?.method ?? "GET";
      const c: Call = { path, method, body: init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null };
      calls.push(c);
      opts.onApi?.(c);
      const r = routes[`${method} ${path.split("?")[0]}`];
      if (!r) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      const [status, body] = r(c);
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    },
  };
  return { ctx, calls, doc: ctx.canvas as Y.Doc };
}
const makeRow = (c: Call) => ({ id: MAKE, canvasId: "main", frameId: c.body.frameId, makeType: c.body.makeType, title: c.body.title, status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: "t", updatedAt: "t" });
const nodesUsed = (ctx: ToolContext) => ctx.budget.maker?.nodes ?? 0;
const refused: Route = () => [403, { error: "the agent may use only items the user selected" }];
const failed: Route = () => [500, { error: "boom" }];
const imageItem = { id: "lib-1", kind: "image", title: "x", cover: { media: { root: "library", path: "media/a.jpg" }, width: 800, height: 600 }, payload: { media: { root: "library", path: "media/a.jpg" }, width: 800, height: 600 } };
const fontItem = { id: "font-1", kind: "font-family", title: "Söhne", cover: null, assets: [], payload: { family: "Söhne", files: [{ label: "Regular", media: { root: "library", path: "f/s.woff2" }, style: "normal", format: "woff2", variable: false }] } };

describe("maker node budget comes back when nothing was made (opus-pkg-agent-r2-0, r2-1, r2-2)", () => {
  it("make_app_screens: a refused reference or a failed make keeps no node units", async () => {
    const input = APP_MAKER_TOOL_INPUTS.make_app_screens.parse({ title: "Flow", presetId: "app-iphone", screens: [{ name: "A", referenceItemId: "lib-1" }, { name: "B" }] });
    const a = makeCtx({ "GET /items/lib-1": refused });
    await expect(H.make_app_screens(a.ctx, input as never)).rejects.toThrow(/may use only/);
    expect(listFrames(a.doc)).toEqual([]);
    expect(nodesUsed(a.ctx)).toBe(0);
    const b = makeCtx({ "GET /items/lib-1": () => [200, { item: imageItem }], "POST /makes": failed });
    await expect(H.make_app_screens(b.ctx, input as never)).rejects.toThrow(/boom/);
    expect(listFrames(b.doc)).toEqual([]);
    expect(nodesUsed(b.ctx)).toBe(0);
  });

  it("make_storyboard: a refused cover or a failed make keeps no node units", async () => {
    const input = STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard.parse({ title: "Board", presetId: "sb-wide", shots: [{ caption: "a", itemId: "lib-1", text: "Hi" }, { caption: "b" }] });
    const a = makeCtx({ "GET /items/lib-1": refused });
    await expect(H.make_storyboard(a.ctx, input as never)).rejects.toThrow(/may use only/);
    expect(nodesUsed(a.ctx)).toBe(0);
    const b = makeCtx({ "GET /items/lib-1": () => [200, { item: imageItem }], "POST /makes": failed });
    await expect(H.make_storyboard(b.ctx, input as never)).rejects.toThrow(/boom/);
    expect(listFrames(b.doc)).toEqual([]);
    expect(nodesUsed(b.ctx)).toBe(0);
  });

  it("make_storyboard: a rollback that leaves a node behind keeps the units", async () => {
    const input = STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard.parse({ title: "Board", presetId: "sb-wide", shots: [{ caption: "a" }] });
    let doc: Y.Doc;
    const c = makeCtx({
      "POST /makes": (call) => {
        // A person locks the new shot while the make is created: the rollback cannot remove it.
        setLocked(doc, [call.body.frameId], true, "local-user");
        return [500, { error: "boom" }];
      },
    });
    doc = c.doc;
    await expect(H.make_storyboard(c.ctx, input as never)).rejects.toThrow(/Cleanup was not complete/);
    expect(listFrames(doc)).toHaveLength(1);
    expect(nodesUsed(c.ctx)).toBe(1);
  });

  it("make_clip: a failed make or timeline write keeps no node units", async () => {
    const input = { presetId: "clip-wide", title: "Clip", segments: [{ itemId: "lib-1", durationS: 2 }] } as never;
    const a = makeCtx({ "GET /items/lib-1": () => [200, { item: imageItem }], "POST /makes": failed });
    await expect(H.make_clip(a.ctx, input)).rejects.toThrow(/boom/);
    expect(listFrames(a.doc)).toEqual([]);
    expect(nodesUsed(a.ctx)).toBe(0);
    const b = makeCtx({ "GET /items/lib-1": () => [200, { item: imageItem }], "POST /makes": (c) => [201, { make: makeRow(c) }], [`PUT /makes/${MAKE}/clip`]: () => [409, { error: "the clip changed" }] });
    await expect(H.make_clip(b.ctx, input)).rejects.toThrow(/clip changed/);
    expect(nodesUsed(b.ctx)).toBe(0);
  });
});

describe("maker node units come back only after the rollback sync answers (review round 1, WARN 2)", () => {
  const syncDown = () => Promise.reject(new Error("sync down"));
  const deletes = (calls: Call[]) => calls.filter((c) => c.method === "DELETE");

  it("make_app_screens: a rejected rollback flush keeps the units and the make", async () => {
    const input = APP_MAKER_TOOL_INPUTS.make_app_screens.parse({ title: "Flow", presetId: "app-iphone", screens: [{ name: "A" }, { name: "B" }] });
    let n = 0;
    const c = makeCtx({ "POST /makes": (call) => [201, { make: makeRow(call) }], [`DELETE /makes/${MAKE}`]: () => [200, { deleted: MAKE }] });
    // The build's own flush fails (the error), then the rollback's flush fails too.
    c.ctx.flush = () => (++n, syncDown());
    await expect(H.make_app_screens(c.ctx, input as never)).rejects.toThrow(/sync down/);
    expect(n).toBe(2);
    expect(nodesUsed(c.ctx)).toBeGreaterThan(0);
    expect(deletes(c.calls)).toEqual([]);
  });

  it("make_storyboard: a rejected rollback flush keeps the units", async () => {
    const input = STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard.parse({ title: "Board", presetId: "sb-wide", shots: [{ caption: "a" }] });
    const c = makeCtx({ "POST /makes": failed });
    c.ctx.flush = syncDown;
    await expect(H.make_storyboard(c.ctx, input as never)).rejects.toThrow();
    expect(nodesUsed(c.ctx)).toBe(1);
  });

  it("make_clip: a rejected rollback flush keeps the units and the make, and throws the first error", async () => {
    const input = { presetId: "clip-wide", title: "Clip", segments: [{ itemId: "lib-1", durationS: 2 }] } as never;
    const c = makeCtx({ "GET /items/lib-1": () => [200, { item: imageItem }], "POST /makes": (call) => [201, { make: makeRow(call) }], [`PUT /makes/${MAKE}/clip`]: () => [409, { error: "the clip changed" }], [`DELETE /makes/${MAKE}`]: () => [200, { deleted: MAKE }] });
    c.ctx.flush = syncDown;
    await expect(H.make_clip(c.ctx, input)).rejects.toThrow(/clip changed/);
    expect(nodesUsed(c.ctx)).toBe(2);
    expect(deletes(c.calls)).toEqual([]);
  });
});

describe("make_brand_kit / compose_ad failure removes the frame and keeps the make, named in the error (astra-pkg-agent-r1-4: left as is; review round 2)", () => {
  const brandSpec = { name: "Ember", palette: [{ name: "Background", hex: "#f5f2ec", role: "background" }, { name: "Text", hex: "#111111", role: "text" }], typefaces: [{ role: "display", family: "Geist", fontItemId: null, weights: [700] }], baseSize: 16, scaleRatio: 1.25, radius: 12, assets: [], voice: [], sourceItemIds: ["lib-1"] };
  const derived = () => [200, { makeId: MAKE, rev: 1, spec: brandSpec, madeFrom: [], plan: [], notes: [] }] as [number, unknown];
  const deletes = (calls: Call[]) => calls.filter((c) => c.method === "DELETE");
  const deriveFails: Route = () => [400, { error: "img-1 is not a font-family item" }];
  const keptFree = new RegExp(`make ${MAKE} was kept with no frame linking it`);

  it("a make this call created (201): frame removed, make kept and named, no DELETE", async () => {
    const { ctx, calls, doc } = makeCtx({ "POST /makes": (c) => [201, { make: makeRow(c) }], [`POST /makes/${MAKE}/brand-kit`]: deriveFails });
    const err = await H.make_brand_kit(ctx, { name: "Ember", fontItemIds: ["img-1"] } as never).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/not a font-family/);
    expect(err?.message).toMatch(keptFree);
    expect(listFrames(doc)).toEqual([]);
    expect(deletes(calls)).toEqual([]);
  });

  it("an existing make (200) is kept and named", async () => {
    const { ctx, calls } = makeCtx({ "POST /makes": (c) => [200, { make: makeRow(c) }], [`POST /makes/${MAKE}/brand-kit`]: deriveFails });
    await expect(H.make_brand_kit(ctx, { name: "Ember", fontItemIds: ["img-1"] } as never)).rejects.toThrow(keptFree);
    expect(deletes(calls)).toEqual([]);
  });

  it("a frame the rollback could not remove (locked) keeps its make, and the error says the frame still links it", async () => {
    let doc: Y.Doc;
    const c = makeCtx({
      "POST /makes": (call) => [201, { make: makeRow(call) }],
      [`POST /makes/${MAKE}/brand-kit`]: () => {
        setLocked(doc, listFrames(doc).map((f) => f.id), true, "local-user");
        return [400, { error: "img-1 is not a font-family item" }];
      },
    });
    doc = c.doc;
    await expect(H.make_brand_kit(c.ctx, { name: "Ember", fontItemIds: ["img-1"] } as never)).rejects.toThrow(new RegExp(`make ${MAKE} was kept and frame .* still links it`));
    expect(listFrames(doc)).toHaveLength(1);
    expect(deletes(c.calls)).toEqual([]);
  });

  it("a kit that was written keeps its make when the flush after it fails; a non-tool error stays 'tool failed'", async () => {
    const { ctx, calls } = makeCtx({
      "POST /makes": (c) => [201, { make: makeRow(c) }],
      [`POST /makes/${MAKE}/brand-kit`]: (c) => (c.body.action === "derive" ? derived() : [200, { makeId: MAKE, rev: 2, outputs: [] }]),
    });
    ctx.flush = () => Promise.reject(new Error("sync down"));
    const err = await H.make_brand_kit(ctx, { name: "Ember" } as never).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/^tool failed\. /);
    expect(err?.message).toMatch(keptFree);
    expect(deletes(calls)).toEqual([]);
  });

  it("compose_ad: a failure keeps the make, created (201) or existing (200), and names it", async () => {
    for (const status of [201, 200]) {
      const c = makeCtx({ "POST /makes": (call) => [status, { make: makeRow(call) }], [`POST /makes/${MAKE}/brand-kit`]: () => [403, { error: "the agent may use only items the user selected" }] });
      const err = await H.compose_ad(c.ctx, { presetId: "ad-square", headline: "Hi" } as never).then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(/may use only/);
      expect(err?.message).toMatch(keptFree);
      expect(listFrames(c.doc)).toEqual([]);
      expect(deletes(c.calls)).toEqual([]);
    }
  });
});

describe("add_text places against the frame as it is after the font fetch (neon-pkg-agent-r1-5)", () => {
  it("a frame moved while the font loads does not shift the default y", async () => {
    let doc!: Y.Doc;
    let frameId = "";
    let move = false;
    const c = makeCtx({ "GET /items/font-1": () => [200, { item: fontItem }] }, {
      onApi: (call) => {
        // The person drags the frame 300 px down while the font item is fetched.
        if (move && call.path.startsWith("/items/font-1")) moveBy(doc, [frameId], 0, 300, "local-user");
      },
    });
    doc = c.doc;
    frameId = ((await H.create_frame(c.ctx, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 })) as { frameId: string }).frameId;
    const first = (await H.add_text(c.ctx, { frameId, text: "Head", y: 100 })) as { y: number; height: number };
    const pad = Math.round(1080 * 0.06);
    move = true;
    const out = (await H.add_text(c.ctx, { frameId, text: "Body", style: { fontItemId: "font-1" } })) as { y: number };
    expect(getFrame(doc, frameId)!.top).toBe(300);
    expect(out.y).toBe(first.y + first.height + Math.round(pad / 2));
  });
});

describe("animate_nodes with steps: [] (neon-pkg-agent-r1-6)", () => {
  it("reports endsAtS 0, not null, for a cleared animation", async () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "motion", width: 640, height: 360, x: 0, y: 0, name: "Promo" }, ME);
    const a = addText(doc, { frameId, text: "Headline", width: 400, height: 60, y: 40 }, ME);
    const { ctx } = makeCtx({}, { canvas: doc });
    const out = await H.animate_nodes(ctx, MOTION_MAKER_TOOL_INPUTS.animate_nodes.parse({ frameId, set: [{ nodeId: a, steps: [] }] }) as never);
    const body = JSON.parse((out as string).slice(UNTRUSTED_PREFIX.length + 1));
    expect(body.nodes).toEqual([expect.objectContaining({ nodeId: a, steps: 0, endsAtS: 0 })]);
  });
});

describe("build_site under a Connect pairing's canvas cap (neon-pkg-agent-r1-2)", () => {
  it("refuses a new site frame past maxCardCanvasBytes and writes nothing", async () => {
    const { ctx, calls, doc } = makeCtx({ "POST /makes": (c) => [201, { make: makeRow(c) }] });
    ctx.config = { ...ctx.config, maxCardCanvasBytes: Y.encodeStateAsUpdate(doc).byteLength };
    const before = Buffer.from(Y.encodeStateAsUpdate(doc));
    const pages = [{ path: "index", title: "Home", sections: [{ html: '<section class="p-8"><h1>Hi</h1></section>' }] }];
    await expect(H.build_site(ctx, { title: "Drop", pages } as never)).rejects.toThrow(/too large/);
    expect(Buffer.from(Y.encodeStateAsUpdate(doc)).equals(before)).toBe(true);
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
    expect(nodesUsed(ctx)).toBe(0);
    expect(ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
  });

  // Review round 1 (WARN 3): the frame alone fits, the frame plus its make link does not.
  const SITE_PAGES = [{ path: "index", title: "Home", file: "index.html" }];
  const SITE_SPEC = { title: "Drop", lang: "en", palette: [], fontItemIds: [], mode: "static", pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<p>Hi</p>" }] }] };
  const siteVersion = (rev: number) => ({ rev, kind: "build", createdAt: "2026-12-15T00:00:00.000Z", note: "Built 1 page", pages: SITE_PAGES, bytes: 10, fromRev: null, warnings: [], source: "spec" });
  const siteState = (frameId: string, rev: number) => ({ makeId: MAKE, title: "Drop", canvasId: "main", frameId, rev, pages: SITE_PAGES, versions: [siteVersion(rev)], spec: SITE_SPEC, lastExport: null });
  const pages = [{ path: "index", title: "Home", sections: [{ html: '<section class="p-8"><h1>Hi</h1></section>' }] }];
  /** Bytes of `doc` with one more site frame, and with that frame linked too, written as `doc`'s client. */
  function sizes(doc: Y.Doc): { frame: number; linked: number } {
    const scratch = new Y.Doc({ gc: doc.gc });
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
    scratch.clientID = doc.clientID;
    const id = createFrame(scratch, { makeType: "site", presetId: "site-desktop", name: "Drop", x: 0, y: 0 }, "agent:chat");
    const frame = Y.encodeStateAsUpdate(scratch).byteLength;
    setFrameMake(scratch, id, MAKE, "agent:chat");
    const linked = Y.encodeStateAsUpdate(scratch).byteLength;
    scratch.destroy();
    return { frame, linked };
  }

  it("refuses before any POST when the frame fits under the cap but the frame with its make link does not", async () => {
    const { ctx, calls, doc } = makeCtx({ "POST /makes": (c) => [201, { make: makeRow(c) }] });
    const { frame, linked } = sizes(doc);
    expect(linked).toBeGreaterThan(frame);
    ctx.config = { ...ctx.config, maxCardCanvasBytes: frame };
    const before = Buffer.from(Y.encodeStateAsUpdate(doc));
    await expect(H.build_site(ctx, { title: "Drop", pages } as never)).rejects.toThrow(/too large/);
    expect(Buffer.from(Y.encodeStateAsUpdate(doc)).equals(before)).toBe(true);
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
    expect(nodesUsed(ctx)).toBe(0);
    expect(ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
  });

  it("a canvas that grows during the build refuses the link: the frame goes, and the built make is kept and named (round 2)", async () => {
    let doc: Y.Doc;
    let agentFrame = "";
    const c = makeCtx({
      "POST /makes": (call) => ((agentFrame = call.body.frameId), [201, { make: makeRow(call) }]),
      [`POST /makes/${MAKE}/site/build`]: () => {
        // A person adds a frame while the build runs: the link no longer fits.
        createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Person", x: 9000, y: 9000 }, "local-user");
        return [200, { state: siteState(agentFrame, 1), version: siteVersion(1) }];
      },
      [`DELETE /makes/${MAKE}`]: () => [200, { deleted: MAKE }],
    });
    doc = c.doc;
    c.ctx.config = { ...c.ctx.config, maxCardCanvasBytes: sizes(doc).linked };
    await expect(H.build_site(c.ctx, { title: "Drop", pages } as never)).rejects.toThrow(new RegExp(`too large[\\s\\S]*make ${MAKE} \\(rev 1\\) was kept with no frame linking it`));
    expect(listFrames(doc).map((f) => f.name)).toEqual(["Person"]);
    expect(c.calls.filter((x) => x.method === "DELETE")).toEqual([]);
    expect(nodesUsed(c.ctx)).toBe(0);
    // The built make is kept, so the build stays spent.
    expect(c.ctx.budget.maker?.siteBuilds).toBe(1);
  });

  it("a canvas that grows while the make is created refuses the link before the build: the frame goes, the make is kept and named (round 2)", async () => {
    let doc: Y.Doc;
    const c = makeCtx({
      "POST /makes": (call) => {
        createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Person", x: 9000, y: 9000 }, "local-user");
        return [201, { make: makeRow(call) }];
      },
      [`DELETE /makes/${MAKE}`]: () => [200, { deleted: MAKE }],
    });
    doc = c.doc;
    c.ctx.config = { ...c.ctx.config, maxCardCanvasBytes: sizes(doc).linked };
    await expect(H.build_site(c.ctx, { title: "Drop", pages } as never)).rejects.toThrow(new RegExp(`Nothing was built; make ${MAKE} was kept with no frame linking it`));
    expect(listFrames(doc).map((f) => f.name)).toEqual(["Person"]);
    expect(c.calls.map((x) => `${x.method} ${x.path}`)).toEqual(["POST /makes"]);
    expect(nodesUsed(c.ctx)).toBe(0);
    expect(c.ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
  });

  it("undo before any build: a rejected rollback flush keeps the node unit, gives the build back and throws the first error (round 2)", async () => {
    const { ctx, doc } = makeCtx({ "POST /makes": () => [500, { error: "boom" }] });
    ctx.flush = () => Promise.reject(new Error("sync down"));
    const err = await H.build_site(ctx, { title: "Drop", pages } as never).then(() => null, (e: Error) => e);
    expect(listFrames(doc)).toEqual([]);
    expect(nodesUsed(ctx)).toBe(1);
    expect(ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
    expect(err?.message).toMatch(/boom/);
  });

  it("a refused link whose removal does not sync keeps the units and the make", async () => {
    let doc: Y.Doc;
    let agentFrame = "";
    const c = makeCtx({
      "POST /makes": (call) => ((agentFrame = call.body.frameId), [201, { make: makeRow(call) }]),
      [`POST /makes/${MAKE}/site/build`]: () => {
        createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Person", x: 9000, y: 9000 }, "local-user");
        return [200, { state: siteState(agentFrame, 1), version: siteVersion(1) }];
      },
      [`DELETE /makes/${MAKE}`]: () => [200, { deleted: MAKE }],
    });
    doc = c.doc;
    c.ctx.flush = () => Promise.reject(new Error("sync down"));
    c.ctx.config = { ...c.ctx.config, maxCardCanvasBytes: sizes(doc).linked };
    await expect(H.build_site(c.ctx, { title: "Drop", pages } as never)).rejects.toThrow(/was kept with no frame linking it \(the sync did not answer\)/);
    expect(c.calls.filter((x) => x.method === "DELETE")).toEqual([]);
    expect(nodesUsed(c.ctx)).toBe(1);
    expect(c.ctx.budget.maker?.siteBuilds).toBe(1);
  });
});

describe("estimate_generation anchors a selected frame layer at its frame (opus-pkg-agent-r1-0)", () => {
  it("places beside the frame, not beside the layer inside it", async () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Ad" }, "local-user");
    const layer = addText(doc, { frameId, text: "Hi", x: 100, y: 100, width: 200, height: 60 }, "local-user");
    const { ctx, calls } = makeCtx({ "POST /generate/estimate": () => [200, { estimate: { credits: 1 } }] }, { canvas: doc, selected: [layer] });
    await H.estimate_generation(ctx, { mode: "generate", prompt: "a chair", loose: true } as never);
    const f = getFrame(doc, frameId)!;
    expect(calls[0]!.body.canvas).toMatchObject({ x: f.left + f.width / 2 + PLACEMENT_GAP, y: f.top, align: "left" });
  });

  it("keeps an item inside a section anchored at the item", async () => {
    const doc = createCanvasDoc();
    const item = ops.placeItem(doc, { itemId: "lib-1", itemKind: "image", x: 0, y: 0, width: 100, height: 100, cache: { title: "x", width: 100, height: 100 } }, "local-user");
    agentCreateSection(doc, { name: "Group", nodeIds: [item] }, ME);
    const { ctx, calls } = makeCtx({ "POST /generate/estimate": () => [200, { estimate: { credits: 1 } }] }, { canvas: doc, selected: [item] });
    await H.estimate_generation(ctx, { mode: "generate", prompt: "a chair", loose: true } as never);
    expect(calls[0]!.body.canvas).toMatchObject({ x: 50 + PLACEMENT_GAP, y: 0 });
  });
});

describe("remove_nodes counts cascaded layers before removing (opus-pkg-agent-r1-1)", () => {
  it("refuses a frame whose layers would overrun the run's removal cap, removing nothing", async () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Ad" }, ME);
    for (let i = 0; i < 30; i++) addText(doc, { frameId, text: `t${i}`, x: 10, y: 10 + i * 20, width: 100, height: 20 }, ME);
    const { ctx } = makeCtx({}, { canvas: doc });
    expect(ctx.config.maxRemovals).toBe(20);
    await expect(H.remove_nodes(ctx, { nodeIds: [frameId] })).rejects.toThrow(/at most 20 nodes/);
    expect(getFrame(doc, frameId)).not.toBeNull();
    expect(frameChildren(doc, frameId)).toHaveLength(30);
    expect(ctx.budget.removals).toBe(0);
  });

  it("still removes a frame whose layers fit, and counts them", async () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Ad" }, ME);
    for (let i = 0; i < 5; i++) addText(doc, { frameId, text: `t${i}`, x: 10, y: 10 + i * 20, width: 100, height: 20 }, ME);
    const { ctx } = makeCtx({}, { canvas: doc });
    await H.remove_nodes(ctx, { nodeIds: [frameId] });
    expect(getFrame(doc, frameId)).toBeNull();
    expect(ctx.budget.removals).toBe(6);
  });
});

describe("view_frame gives back a view the server refused without counting (astra-pkg-agent-r1-1)", () => {
  it("a 400 site refusal costs no local view", async () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Ad" }, ME);
    const { ctx } = makeCtx({ "POST /agent/view": () => [400, { error: "site requires one built site written this run without timesMs" }] }, { canvas: doc });
    await expect(H.view_frame(ctx, { frameIds: [frameId], site: {} } as never)).rejects.toThrow(/site requires/);
    expect(ctx.budget.views).toBe(0);
  });

  it("a counted failure (409, run ended) keeps the view spent", async () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Ad" }, ME);
    const { ctx } = makeCtx({ "POST /agent/view": () => [409, { error: "the run has ended" }] }, { canvas: doc });
    await expect(H.view_frame(ctx, { frameIds: [frameId] } as never)).rejects.toThrow(/run has ended/);
    expect(ctx.budget.views).toBe(1);
  });
});

describe("image receipts fit every view a run may make (neon-pkg-agent-r1-0)", () => {
  it("records a site review image after 8 full view_items calls", async () => {
    const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
    const hash = createHash("sha256").update(JPEG, "base64").digest("hex") + "\n";
    const dir = mkdtempSync(join(tmpdir(), "stash-receipts-w3-"));
    const conf = join(dir, ".gemini", "config");
    mkdirSync(conf, { recursive: true });
    const file = join(conf, `views-${randomUUID()}.sha256`);
    writeFileSync(file, hash.repeat(MAX_VIEW_CALLS * 6), { mode: 0o600 });
    const previous = process.env.STASH_AGY_VIEWS;
    process.env.STASH_AGY_VIEWS = file;
    const { ctx } = makeCtx({ "POST /agent/view": () => [200, { images: [{ frameId: "f", name: "Site", width: 10, height: 10, mimeType: "image/jpeg", data: JPEG }], skipped: [] }] });
    const server = buildServer(ctx, { ...H, view_frame: H.view_frame });
    const client = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(a), client.connect(b)]);
      const frameId = createFrame(ctx.canvas!, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Ad" }, ME);
      for (let i = 0; i < SITE_REVIEW_VIEWS; i++) {
        const out = await client.callTool({ name: "view_frame", arguments: { frameIds: [frameId] } });
        expect(out.isError).toBeFalsy();
      }
      expect(readFileSync(file, "utf8")).toBe(hash.repeat(MAX_VIEW_CALLS * 6 + SITE_REVIEW_VIEWS));
      // Past every view a run may make, the file is still capped.
      expect((await client.callTool({ name: "view_frame", arguments: { frameIds: [frameId] } })).isError).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.STASH_AGY_VIEWS;
      else process.env.STASH_AGY_VIEWS = previous;
      await client.close();
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

