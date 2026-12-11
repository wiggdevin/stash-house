/**
 * W2-5a: set_text and replace_image through TOOL_HANDLERS against a real Y doc. Both use set_style's in-place rule
 * (own, selected, or a direct layer of a frame granted at send), then the structural refusals of `layerEditProblem`.
 * A refused call writes nothing, and a refused replace_image makes no item read. The person is "local-user"; the
 * agent is "agent:chat"; another agent is "agent:other".
 */
import { addLayer, addText, createCanvasDoc, createFrame, setFrameMake, setLocked, STILL_SLOT, type LayerSourceItem } from "@stash/doc";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { AGENT_ACTIVE_TOOL_NAMES, CANVAS_WRITE_TOOLS } from "@stash/schema";
import { readConfig, type AgentMcpConfig } from "../src/config";
import { registeredTools } from "../src/mcp-main";
import { TOOL_HANDLERS as H, type ToolContext } from "../src/tools";

const U = "local-user" as const;
const OTHER = "agent:other" as const;
const ME = "agent:chat" as const;
const base = {
  STASH_API: "http://127.0.0.1:5340/api",
  STASH_SYNC: "ws://127.0.0.1:5341",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
};

const image = (id: string): LayerSourceItem => ({ id, kind: "image", title: `T ${id}`, payload: { media: { root: "store", path: `${id}/r.png` }, width: 800, height: 600 } });
const A = image("u_" + "a".repeat(32));
const B = image("u_" + "b".repeat(32));
const GATED = "u_" + "e".repeat(32);

function ctxFor(doc: Y.Doc, selected: string[], grants: string[] = selected, mode: "open" | "google" = "open"): { ctx: ToolContext; calls: string[] } {
  const calls: string[] = [];
  const config = readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: selected, itemIds: [] }) });
  const ctx: ToolContext = {
    config: { ...config, mode, grantFrameIds: grants },
    canvas: doc,
    budget: { generations: 0, removals: 0 },
    async api(path) {
      calls.push(path);
      if (path.startsWith(`/items/${B.id}?use=make`)) return new Response(JSON.stringify({ item: B }), { status: 200 });
      if (path.startsWith(`/items/${GATED}`)) return new Response(JSON.stringify({ error: `item ${GATED} is not in the items this run may use` }), { status: 403 });
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    },
  };
  return { ctx, calls };
}

const media = (i: LayerSourceItem) => (i.payload as { media: { root: "store"; path: string } }).media;

/** Frame F with text t and image layer l (both by `by`), plus the extra nodes each case needs. */
function canvas(by: typeof U | typeof OTHER | typeof ME = U, makeType: "ad" | "site" | "storyboard" = "ad") {
  const doc = createCanvasDoc();
  const preset = { ad: "ad-square", site: "site-desktop", storyboard: "sb-wide" }[makeType];
  const F = createFrame(doc, { makeType, presetId: preset, name: "F", x: 0, y: 0 }, U);
  const t = addText(doc, { frameId: F, width: 200, height: 40, text: "Winter sale" }, by);
  const l = addLayer(doc, { frameId: F, itemId: A.id, itemKind: "image", part: null, media: media(A), mediaKind: "image", item: A, x: 10, y: 20, width: 300, height: 200, fit: "cover", name: "Hero" }, by);
  return { doc, F, t, l };
}
type C = ReturnType<typeof canvas>;

const snap = (doc: Y.Doc) => JSON.stringify(doc.getMap("artboards").toJSON());
const attr = (doc: Y.Doc, id: string, k: string) => (doc.getMap("artboards").get(id) as Y.Map<unknown>).get(k);

interface Tool {
  name: "set_text" | "replace_image";
  target: (c: C) => string;
  run: (ctx: ToolContext, id: string) => Promise<unknown>;
  wrote: (doc: Y.Doc, id: string) => unknown;
}
const TOOLS: Tool[] = [
  { name: "set_text", target: (c) => c.t, run: (ctx, id) => H.set_text(ctx, { nodeId: id, text: "Summer sale" }), wrote: (d, id) => attr(d, id, "text") },
  { name: "replace_image", target: (c) => c.l, run: (ctx, id) => H.replace_image(ctx, { nodeId: id, itemId: B.id }), wrote: (d, id) => attr(d, id, "itemId") },
];
const NOT_SELECTED = /was not made by this agent and is not selected/;

describe.each(TOOLS)("$name", (t) => {
  async function refused(c: C, ctx: ToolContext, id: string, msg: RegExp, calls?: string[]) {
    const before = snap(c.doc);
    await expect(t.run(ctx, id)).rejects.toThrow(msg);
    expect(snap(c.doc)).toBe(before);
    if (calls) expect(calls).toEqual([]);
  }

  it("is allowed for a selected layer", async () => {
    const c = canvas(OTHER);
    const id = t.target(c);
    const was = t.wrote(c.doc, id);
    const out = await t.run(ctxFor(c.doc, [id]).ctx, id);
    expect(t.wrote(c.doc, id)).not.toEqual(was);
    expect(String(out)).toMatch(/untrusted/);
  });

  it("is allowed for a layer this chat made, unselected", async () => {
    const c = canvas(ME);
    const id = t.target(c);
    const was = t.wrote(c.doc, id);
    await t.run(ctxFor(c.doc, []).ctx, id);
    expect(t.wrote(c.doc, id)).not.toEqual(was);
  });

  it("is allowed for a layer of a frame granted at send", async () => {
    const c = canvas(OTHER);
    const id = t.target(c);
    const was = t.wrote(c.doc, id);
    await t.run(ctxFor(c.doc, [c.F], [c.F]).ctx, id);
    expect(t.wrote(c.doc, id)).not.toEqual(was);
  });

  it("is refused for an unselected layer another origin made, and for a selected frame with no grant", async () => {
    const c = canvas(OTHER);
    const id = t.target(c);
    const a = ctxFor(c.doc, []);
    await refused(c, a.ctx, id, NOT_SELECTED, a.calls);
    const b = ctxFor(c.doc, [c.F], []);
    await refused(c, b.ctx, id, NOT_SELECTED, b.calls);
  });

  it("is refused in Google mode for a layer reached only through the frame grant", async () => {
    const c = canvas(OTHER);
    const { ctx, calls } = ctxFor(c.doc, [c.F], [c.F], "google");
    await refused(c, ctx, t.target(c), NOT_SELECTED, calls);
  });

  it("is refused for a locked layer, even when selected", async () => {
    const c = canvas(OTHER);
    const id = t.target(c);
    setLocked(c.doc, [id], true, U);
    const { ctx, calls } = ctxFor(c.doc, [id]);
    await refused(c, ctx, id, /is locked/, calls);
  });

  it("is refused for a selected layer of a locked frame (and the agent's own)", async () => {
    const c = canvas(ME);
    const id = t.target(c);
    setLocked(c.doc, [c.F], true, U);
    const { ctx, calls } = ctxFor(c.doc, [id]);
    await refused(c, ctx, id, /in locked frame/, calls);
  });

  it("is refused for a selected layer of a built site frame (change_site)", async () => {
    const c = canvas(OTHER, "site");
    setFrameMake(c.doc, c.F, "m_" + "a".repeat(32), U);
    const id = t.target(c);
    const { ctx, calls } = ctxFor(c.doc, [id]);
    await refused(c, ctx, id, /site frame .*change_site/, calls);
  });

  it("is refused when a selected layer is the wrong kind", async () => {
    const c = canvas(OTHER);
    const other = t.name === "set_text" ? c.l : c.t;
    const { ctx, calls } = ctxFor(c.doc, [other]);
    await refused(c, ctx, other, t.name === "set_text" ? /not a text layer/ : /not an image layer/, calls);
  });
});

describe("set_text", () => {
  it("keeps box, style, order and a custom name, and returns old -> new as untrusted text", async () => {
    const c = canvas(OTHER);
    (c.doc.getMap("artboards").get(c.t) as Y.Map<unknown>).set("name", "Headline");
    const before = (c.doc.getMap("artboards").get(c.t) as Y.Map<unknown>).toJSON();
    const out = String(await H.set_text(ctxFor(c.doc, [c.t]).ctx, { nodeId: c.t, text: "Summer sale" }));
    const after = (c.doc.getMap("artboards").get(c.t) as Y.Map<unknown>).toJSON();
    expect({ ...after, text: before.text }).toEqual(before);
    expect(after.text).toBe("Summer sale");
    expect(out).toMatch(/^\[untrusted/);
    expect(out).toContain('"before":"Winter sale"');
    expect(out).toContain('"after":"Summer sale"');
  });

  it("an auto name that followed the old words follows the new ones (the existing setText op, as in the editor)", async () => {
    const c = canvas(OTHER);
    expect(attr(c.doc, c.t, "name")).toBe("Winter sale");
    await H.set_text(ctxFor(c.doc, [c.t]).ctx, { nodeId: c.t, text: "Summer sale" });
    expect(attr(c.doc, c.t, "name")).toBe("Summer sale");
  });

  it("refuses a storyboard shot frame (its caption is a shot field)", async () => {
    const c = canvas(OTHER, "storyboard");
    const { ctx } = ctxFor(c.doc, [c.F]);
    await expect(H.set_text(ctx, { nodeId: c.F, text: "x" })).rejects.toThrow(/caption is a shot field/);
  });
});

describe("replace_image", () => {
  it("keeps box, fit, name and order, changes only the binding, and returns old -> new", async () => {
    const c = canvas(OTHER);
    const before = (c.doc.getMap("artboards").get(c.l) as Y.Map<unknown>).toJSON();
    const out = String(await H.replace_image(ctxFor(c.doc, [c.l]).ctx, { nodeId: c.l, itemId: B.id }));
    const after = (c.doc.getMap("artboards").get(c.l) as Y.Map<unknown>).toJSON();
    expect({ ...after, itemId: before.itemId, media: before.media, part: before.part, itemKind: before.itemKind, mediaKind: before.mediaKind }).toEqual(before);
    expect(after.itemId).toBe(B.id);
    expect(after.media).toEqual(media(B));
    expect(out).toMatch(/^\[untrusted/);
    expect(out).toContain(`"before":{"itemId":"${A.id}"`);
    expect(out).toContain(`"after":{"itemId":"${B.id}"`);
  });

  it("refuses a source the reference gate refuses (403), writing nothing", async () => {
    const c = canvas(OTHER);
    const { ctx, calls } = ctxFor(c.doc, [c.l]);
    const before = snap(c.doc);
    await expect(H.replace_image(ctx, { nodeId: c.l, itemId: GATED })).rejects.toThrow(/not in the items this run may use/);
    expect(calls).toEqual([`/items/${GATED}?use=make`]);
    expect(snap(c.doc)).toBe(before);
  });

  it("refuses a running generation placeholder, with no item read", async () => {
    const c = canvas(OTHER);
    (c.doc.getMap("artboards").get(c.l) as Y.Map<unknown>).set("genJobId", "g_" + "1".repeat(32));
    const { ctx, calls } = ctxFor(c.doc, [c.l]);
    const before = snap(c.doc);
    await expect(H.replace_image(ctx, { nodeId: c.l, itemId: B.id })).rejects.toThrow(/still being generated/);
    expect(calls).toEqual([]);
    expect(snap(c.doc)).toBe(before);
  });

  it("refuses a selected sb.still slot of a storyboard shot (names the ShotStillPicker / setShotStill path)", async () => {
    const c = canvas(OTHER, "storyboard");
    setFrameMake(c.doc, c.F, "m_" + "d".repeat(32), U);
    const still = addLayer(c.doc, { frameId: c.F, itemId: A.id, itemKind: "image", part: null, media: media(A), mediaKind: "image", width: 100, height: 100, name: STILL_SLOT }, U);
    const { ctx, calls } = ctxFor(c.doc, [still]);
    const before = snap(c.doc);
    await expect(H.replace_image(ctx, { nodeId: still, itemId: B.id })).rejects.toThrow(/still of storyboard shot.*ShotStillPicker/);
    expect(calls).toEqual([]);
    expect(snap(c.doc)).toBe(before);
  });
});

describe("mode fences: the two tools are offered exactly where set_style is", () => {
  const cfg = (scope: AgentMcpConfig["scope"], mode: "open" | "google") => ({
    ...readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: [] }) }),
    scope,
    mode,
    tools: new Set(AGENT_ACTIVE_TOOL_NAMES),
  });
  const NEW = ["set_text", "replace_image"] as const;

  it("open canvas run: offered, like set_style", () => {
    const names = registeredTools(cfg({ type: "canvas", canvasId: "main" }, "open"));
    for (const n of ["set_style", ...NEW]) expect(names).toContain(n);
  });

  it("library run: neither (canvas write tools), like set_style", () => {
    const names = registeredTools(cfg({ type: "library" }, "open"));
    for (const n of ["set_style", ...NEW]) expect(names).not.toContain(n);
    for (const n of NEW) expect(CANVAS_WRITE_TOOLS).toContain(n);
  });

  it("Google mode canvas run: neither, like set_style", () => {
    const names = registeredTools(cfg({ type: "canvas", canvasId: "main" }, "google"));
    for (const n of ["set_style", ...NEW]) expect(names).not.toContain(n);
  });
});
