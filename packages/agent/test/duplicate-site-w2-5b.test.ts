/**
 * W2-5b duplicate_site against a stubbed loopback API and a real Y doc: the copy is a new frame beside the source with
 * the new make the route answers, in one agent transaction (one undo step); the source frame never changes; every
 * refusal happens before the copy request; a copy that cannot be placed deletes the new make; the mode fences.
 */
import { LOCAL, createCanvasDoc, createFrame, createUndoManager, getFrame, listFrames, setFrameMake, setLocked, showSitePages, uuidv7 } from "@stash/doc";
type FrameNode = NonNullable<ReturnType<typeof getFrame>>;
import { AGENT_ACTIVE_TOOL_NAMES, CANVAS_WRITE_TOOLS, MAKER_RUN_CAPS, SITE_MAKER_TOOL_INPUTS } from "@stash/schema";
import { describe, expect, it } from "vitest";
import type { Doc } from "yjs";
import { readConfig, type AgentMcpConfig } from "../src/config";
import { descriptions, handlers as H } from "../src/maker/site";
import { registeredTools } from "../src/mcp-main";
import { UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

const MAKE = "m_" + "d".repeat(32);
const COPY = "m_" + "e".repeat(32);
const NOW = "2026-12-11T00:00:00.000Z";
const base = {
  STASH_API: "http://127.0.0.1:5346/api",
  STASH_SYNC: "ws://127.0.0.1:5347",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
};
const AGENT = "agent:chat";
const page = { path: "index", title: "Home", file: "index.html" };
const version = (rev: number) => ({ rev, kind: "build", createdAt: NOW, note: "Built", pages: [page], bytes: 10, fromRev: null, warnings: [], source: "spec" });
const state = (rev: number, frameId: string, makeId = MAKE) => ({ makeId, title: "Drop", canvasId: "main", frameId, rev, pages: rev ? [page] : [], versions: rev ? [version(rev)] : [], spec: null, lastExport: null });

type Call = { path: string; method: string; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
function makeCtx(opts: { canvas: Doc; selected?: string[]; scope?: unknown; mode?: "open" | "google"; routes?: Record<string, (c: Call) => [number, unknown]>; during?: (c: Call) => void }) {
  const calls: Call[] = [];
  const config = readConfig({ ...base, ...(opts.scope ? { STASH_AGENT_SCOPE: JSON.stringify(opts.scope) } : {}), STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: opts.selected ?? [], itemIds: [] }) });
  const ctx: ToolContext = {
    config: opts.mode ? ({ ...config, mode: opts.mode } as AgentMcpConfig) : config,
    canvas: opts.canvas,
    budget: { generations: 0, removals: 0 },
    async api(path, init) {
      const c: Call = { path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(c);
      opts.during?.(c);
      const r = opts.routes?.[`${c.method} ${path.split("?")[0]}`];
      if (!r) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      const [status, body] = r(c);
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    },
  };
  return { ctx, calls };
}
const parse = (s: unknown) => {
  const t = String(s);
  expect(t.startsWith(UNTRUSTED_PREFIX + "\n")).toBe(true);
  return JSON.parse(t.slice(UNTRUSTED_PREFIX.length + 1));
};
function site(rev = 3) {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Studio home", x: 0, y: 0 }, LOCAL);
  setFrameMake(doc, frame, MAKE, LOCAL);
  return { doc, frame, routes: routes(frame, rev) };
}
const COPY_FRAME = uuidv7();
const routes = (frame: string, rev = 3): Record<string, (c: Call) => [number, unknown]> => ({
  [`GET /makes/${MAKE}/site`]: () => [200, state(rev, frame)],
  // Fix batch 1 (WARN 4b): the server picks the new frame id and answers it.
  [`POST /makes/${MAKE}/site/duplicate`]: () => [201, { state: state(1, COPY_FRAME, COPY), version: version(1), sourceRev: rev }],
  [`DELETE /makes/${COPY}`]: () => [200, { deleted: COPY }],
});
const box = (f: FrameNode) => ({ l: f.left - f.width / 2, r: f.left + f.width / 2, t: f.top - f.height / 2, b: f.top + f.height / 2 });
const overlaps = (a: FrameNode, b: FrameNode) => {
  const x = box(a), y = box(b);
  return x.l < y.r && y.l < x.r && x.t < y.b && y.t < x.b;
};
const snap = (doc: Doc, id: string) => JSON.parse(JSON.stringify(getFrame(doc, id)));

describe("W2-5b duplicate_site", () => {
  it("makes one new frame beside the source with the new make, same size and type, named '<name> copy'", async () => {
    const { doc, frame, routes: r } = site();
    const before = snap(doc, frame);
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [frame], routes: r });
    const out = parse(await H.duplicate_site(ctx, { frameId: frame }));
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.path).toBe(`/makes/${MAKE}/site/duplicate`);
    expect(Object.keys(post.body)).toEqual([]);
    expect(out).toMatchObject({ frameId: COPY_FRAME, makeId: COPY, rev: 1, sourceFrameId: frame, sourceMakeId: MAKE, sourceRev: 3 });
    expect(out.frameId).not.toBe(frame);
    expect(out.makeId).not.toBe(MAKE);
    const src = getFrame(doc, frame)!, copy = getFrame(doc, out.frameId)!;
    expect(copy).toMatchObject({ makeType: "site", presetId: src.presetId, width: src.width, height: src.height, makeId: COPY, name: "Studio home copy", createdBy: AGENT, parentId: null });
    expect(copy.top).toBe(src.top);
    expect(copy.left).toBeGreaterThan(src.left);
    expect(overlaps(src, copy)).toBe(false);
    expect(snap(doc, frame)).toEqual(before);
    expect(listFrames(doc)).toHaveLength(2);
  });

  it("accepts a title for the copy and names its frame", async () => {
    const { doc, frame, routes } = site();
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [frame], routes: {...routes, ["PATCH /makes/"+COPY]: () => [200,{make:{title:"Variant"}}]} });
    const out = parse(await H.duplicate_site(ctx, { frameId: frame, title:"Variant" }));
    expect(getFrame(doc,out.frameId)?.name).toBe("Variant");
    expect(calls.find(c=>c.method==="PATCH")?.body).toEqual({title:"Variant"});
  });

  it("drops an unplaced copy if naming fails", async () => {
    const { doc, frame, routes } = site();
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [frame], routes });
    await expect(H.duplicate_site(ctx, { frameId: frame, title: "Variant" })).rejects.toThrow(/could not be named/);
    expect(calls.at(-1)).toMatchObject({method:"DELETE", path:"/makes/"+COPY});
    expect(listFrames(doc)).toHaveLength(1);
  });

  it("lands on a free spot when the space to the right is taken", async () => {
    const { doc, frame, routes: r } = site();
    const src = getFrame(doc, frame)!;
    const blocker = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: src.left + src.width + 80, y: src.top }, LOCAL);
    const { ctx } = makeCtx({ canvas: doc, selected: [frame], routes: r });
    const out = parse(await H.duplicate_site(ctx, { frameId: frame }));
    const copy = getFrame(doc, out.frameId)!;
    for (const other of [frame, blocker]) expect(overlaps(getFrame(doc, other)!, copy)).toBe(false);
  });

  it("is one agent transaction: one undo step removes the new frame and leaves the source as it was", async () => {
    const { doc, frame, routes: r } = site();
    const before = snap(doc, frame);
    const undo = createUndoManager(doc, AGENT);
    let txs = 0;
    doc.on("afterTransaction", (t) => void (t.origin === AGENT && t.changed.size > 0 && txs++));
    const { ctx } = makeCtx({ canvas: doc, selected: [frame], routes: r });
    const out = parse(await H.duplicate_site(ctx, { frameId: frame }));
    expect(txs).toBe(1);
    expect(getFrame(doc, out.frameId)).not.toBeNull();
    undo.undo();
    expect(getFrame(doc, out.frameId)).toBeNull();
    expect(listFrames(doc).map((f) => f.id)).toEqual([frame]);
    expect(snap(doc, frame)).toEqual(before);
    expect(undo.canUndo()).toBe(false);
  });

  it("refuses with a plain message, before any copy request: missing, not a site, locked, page view, foreign, no make, not built", async () => {
    const cases: [string, (doc: Doc, frame: string) => { id: string; selected: string[] }, RegExp, number?][] = [
      ["missing", () => ({ id: "nope", selected: ["nope"] }), /not on this canvas/],
      ["not a site", (doc) => { const id = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 5000, y: 0 }, LOCAL); return { id, selected: [id] }; }, /not a site frame/],
      ["locked", (doc, frame) => (setLocked(doc, [frame], true, LOCAL), { id: frame, selected: [frame] }), /locked/],
      ["page view", (doc, frame) => { const [v] = showSitePages(doc, frame, [{ path: "about", title: "About" }], LOCAL); return { id: v!, selected: [v!] }; }, /page view|own frame/i],
      ["foreign", (_d, frame) => ({ id: frame, selected: [] }), /select|made/],
      ["no make", (doc) => { const id = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 5000, y: 0 }, LOCAL); return { id, selected: [id] }; }, /no site yet/],
      ["not built", (_d, frame) => ({ id: frame, selected: [frame] }), /no built version/, 0],
    ];
    for (const [name, setup, msg, rev] of cases) {
      const { doc, frame } = site(rev ?? 3);
      const { id, selected } = setup(doc, frame);
      const frames = listFrames(doc).length;
      const { ctx, calls } = makeCtx({ canvas: doc, selected, routes: routes(frame, rev ?? 3) });
      await expect(H.duplicate_site(ctx, { frameId: id }), name).rejects.toThrow(msg);
      expect(calls.filter((c) => c.method !== "GET"), name).toEqual([]);
      expect(listFrames(doc).length, name).toBe(frames);
    }
  });

  it("refuses a library-scope run and a Google-mode run without any request", async () => {
    const { doc, frame, routes: r } = site();
    for (const opts of [{ scope: { type: "library" } }, { mode: "google" as const }]) {
      const { ctx, calls } = makeCtx({ canvas: doc, selected: [frame], routes: r, ...opts });
      await expect(H.duplicate_site(ctx, { frameId: frame })).rejects.toThrow();
      expect(calls).toEqual([]);
      expect(listFrames(doc)).toHaveLength(1);
    }
  });

  it("deletes the new make and places nothing when the source frame changes during the copy", async () => {
    const { doc, frame, routes: r } = site();
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [frame], routes: r, during: (c) => void (c.method === "POST" && setLocked(doc, [frame], true, LOCAL)) });
    await expect(H.duplicate_site(ctx, { frameId: frame })).rejects.toThrow(/Nothing was copied/);
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: `/makes/${COPY}` });
    expect(listFrames(doc)).toHaveLength(1);
  });

  // Fix batch 1, WARN 2: honest failure handling.
  it("a mismatched answer (the source's own make id, another canvas) is never cleaned up: no DELETE, no refund, no frame, says the outcome is uncertain", async () => {
    for (const bad of [state(1, COPY_FRAME, MAKE), { ...state(1, COPY_FRAME, COPY), canvasId: "other" }]) {
      const { doc, frame, routes: r } = site();
      r[`POST /makes/${MAKE}/site/duplicate`] = () => [201, { state: bad, version: version(1), sourceRev: 3 }];
      const { ctx, calls } = makeCtx({ canvas: doc, selected: [frame], routes: r });
      const err = await H.duplicate_site(ctx, { frameId: frame }).then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(/uncertain/);
      expect(err?.message).not.toMatch(/Nothing was copied/);
      expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
      expect(ctx.budget.maker?.siteBuilds).toBe(1);
      expect(listFrames(doc)).toHaveLength(1);
    }
  });

  it("a cleanup DELETE that answers non-OK or fails names the copied make, does not say nothing was copied and refunds nothing", async () => {
    for (const mode of ["status", "reject"] as const) {
      const { doc, frame, routes: r } = site();
      if (mode === "status") r[`DELETE /makes/${COPY}`] = () => [500, { error: "boom" }];
      const { ctx, calls } = makeCtx({
        canvas: doc, selected: [frame], routes: r,
        during: (c) => {
          if (c.method === "POST") setLocked(doc, [frame], true, LOCAL);
          if (c.method === "DELETE" && mode === "reject") throw new Error("connection reset");
        },
      });
      const err = await H.duplicate_site(ctx, { frameId: frame }).then(() => null, (e: Error) => e);
      expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: `/makes/${COPY}` });
      expect(err?.message, mode).toContain(COPY);
      expect(err?.message, mode).not.toMatch(/Nothing was copied/);
      expect(ctx.budget.maker?.siteBuilds, mode).toBe(1);
      expect(ctx.budget.maker?.nodes, mode).toBe(1);
      expect(listFrames(doc)).toHaveLength(1);
    }
  });

  it("a failed sync flush after placing keeps the make, names it and the frame, and refunds nothing", async () => {
    const { doc, frame, routes: r } = site();
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [frame], routes: r });
    ctx.flush = () => Promise.reject(new Error("sync acknowledgement timed out"));
    const err = await H.duplicate_site(ctx, { frameId: frame }).then(() => null, (e: Error) => e);
    expect(err?.message).toContain(COPY);
    expect(err?.message).toContain(COPY_FRAME);
    expect(err?.message).not.toMatch(/Nothing was copied/);
    expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
    expect(ctx.budget.maker?.siteBuilds).toBe(1);
  });

  it("a server frame id already used on this canvas is not placed; the verified copy is deleted and the budget given back", async () => {
    const { doc, frame, routes: r } = site();
    const clash = createFrame(doc, { id: COPY_FRAME, makeType: "ad", presetId: "ad-square", x: 9000, y: 0 }, LOCAL);
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [frame], routes: r });
    await expect(H.duplicate_site(ctx, { frameId: frame })).rejects.toThrow(/Nothing was copied/);
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: `/makes/${COPY}` });
    expect(getFrame(doc, clash)?.makeType).toBe("ad");
    expect(ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
  });

  it("passes a route refusal on and gives the budget back", async () => {
    const { doc, frame, routes: r } = site();
    r[`POST /makes/${MAKE}/site/duplicate`] = () => [409, { error: "the site has not been built yet" }];
    const { ctx } = makeCtx({ canvas: doc, selected: [frame], routes: r });
    await expect(H.duplicate_site(ctx, { frameId: frame })).rejects.toThrow(/not been built/);
    expect(ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
    expect(ctx.budget.maker?.nodes ?? 0).toBe(0);
    expect(listFrames(doc)).toHaveLength(1);
  });

  it("spends one site build of the run cap", async () => {
    const { doc, frame, routes: r } = site();
    const { ctx } = makeCtx({ canvas: doc, selected: [frame], routes: r });
    ctx.budget.maker = { siteBuilds: MAKER_RUN_CAPS.siteBuilds };
    await expect(H.duplicate_site(ctx, { frameId: frame })).rejects.toThrow();
    expect(listFrames(doc)).toHaveLength(1);
  });

  it("fences: a canvas write tool, registered for open canvas runs only; short description; frameId only", () => {
    expect(CANVAS_WRITE_TOOLS).toContain("duplicate_site");
    expect(AGENT_ACTIVE_TOOL_NAMES).toContain("duplicate_site");
    const cfg = { ...readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: [] }) }), tools: new Set(AGENT_ACTIVE_TOOL_NAMES) } as AgentMcpConfig;
    expect(registeredTools({ ...cfg, mode: "open" } as AgentMcpConfig)).toContain("duplicate_site");
    expect(registeredTools({ ...cfg, mode: "google" } as AgentMcpConfig)).not.toContain("duplicate_site");
    expect(descriptions.duplicate_site.length).toBeLessThanOrEqual(400);
    const s = SITE_MAKER_TOOL_INPUTS.duplicate_site;
    expect(s.safeParse({ frameId: "f" }).success).toBe(true);
    expect(s.safeParse({ frameId: "f", name: "x" }).success).toBe(false);
    expect(s.safeParse({}).success).toBe(false);
  });
});
