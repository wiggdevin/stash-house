/** Site maker agent tools (Maker-D) against a stubbed loopback API and a real Y doc. Spends nothing. */
import { LOCAL, createCanvasDoc, createFrame, getFrame, listFrames, setLocked } from "@stash/doc";
import { MAKER_RUN_CAPS, SITE_MAKER_PENDING, SITE_MAKER_TOOL_INPUTS } from "@stash/schema";
import { describe, expect, it } from "vitest";
import type { Doc } from "yjs";
import { readConfig } from "../src/config";
import { handlers as H } from "../src/maker/site";
import { UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

const MAKE = "m_" + "d".repeat(32);
const NOW = "2026-12-07T00:00:00.000Z";
const base = {
  STASH_API: "http://127.0.0.1:5346/api",
  STASH_SYNC: "ws://127.0.0.1:5347",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: [] }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
};
const page = { path: "index", title: "Home", file: "index.html" };
const version = (rev: number) => ({ rev, kind: rev === 1 ? "build" : "edit", createdAt: NOW, note: rev === 1 ? "Built 1 page" : "Edited 1 text", pages: [page], bytes: 10, fromRev: null, warnings: [], source: rev === 1 ? "spec" : null });
const state = (rev: number, canvasId = "main", frameId = "f") => ({ makeId: MAKE, title: "Drop", canvasId, frameId, rev, pages: [page], versions: [version(rev)], spec: null, lastExport: null });
const make = (frameId: string) => ({ id: MAKE, canvasId: "main", frameId, makeType: "site", title: "Drop", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: NOW, updatedAt: NOW });

type Call = { path: string; method: string; body: any };
function makeCtx(opts: { canvas?: Doc; selected?: string[]; routes?: Record<string, (c: Call) => [number, unknown]> } = {}) {
  const calls: Call[] = [];
  const ctx: ToolContext = {
    config: readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: opts.selected ?? [], itemIds: [] }) }),
    canvas: opts.canvas ?? createCanvasDoc(),
    budget: { generations: 0, removals: 0 },
    async api(path, init) {
      const c: Call = { path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(c);
      const r = opts.routes?.[`${c.method} ${path}`];
      if (!r) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      const [status, body] = r(c);
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    },
  };
  return { ctx, calls };
}
const parse = (s: unknown) => {
  expect(String(s).startsWith(UNTRUSTED_PREFIX)).toBe(true);
  return JSON.parse(String(s).slice(UNTRUSTED_PREFIX.length + 1));
};
const pages = [{ path: "index", title: "Home", sections: [{ html: '<section class="p-8"><h1>Hi</h1></section>' }] }];

describe("site maker tools", () => {
  it("are no longer pending", () => {
    expect(SITE_MAKER_PENDING).toEqual([]);
  });

  it("build_site creates a site frame, its make and the first version", async () => {
    const doc = createCanvasDoc();
    const { ctx, calls } = makeCtx({
      canvas: doc,
      routes: {
        "POST /makes": (c) => [201, { make: make(c.body.frameId) }],
        [`POST /makes/${MAKE}/site/build`]: () => [200, { state: state(1), version: version(1) }],
      },
    });
    const out = parse(await H.build_site(ctx, { title: "Drop", pages } as never));
    const frame = getFrame(doc, out.frameId)!;
    expect(frame.makeType).toBe("site");
    expect(frame.makeId).toBe(MAKE);
    expect(frame.createdBy).toBe("agent:chat");
    expect(out).toMatchObject({ makeId: MAKE, rev: 1, frameCreated: true });
    expect(out.pages[0].preview).toBe(`/makes/site/${MAKE}/1/index.html`);
    const build = calls.find((c) => c.path.endsWith("/site/build"))!;
    expect(build.body).toMatchObject({ source: "spec", expectRev: 0, spec: { title: "Drop", palette: [], fontItemIds: [], pages, mode: "static" } });
  });

  it("build_site sends the mode it is given, so a plan's scroll site needs no scroll act in the html", async () => {
    const mode = SITE_MAKER_TOOL_INPUTS.build_site.shape.mode;
    expect(mode.parse("scroll")).toBe("scroll");
    expect(mode.parse(undefined)).toBeUndefined();
    expect(mode.safeParse("video").success).toBe(false);
    const { ctx, calls } = makeCtx({
      routes: {
        "POST /makes": (c) => [201, { make: make(c.body.frameId) }],
        [`POST /makes/${MAKE}/site/build`]: () => [200, { state: state(1), version: version(1) }],
      },
    });
    await H.build_site(ctx, { title: "Drop", pages, mode: "scroll" } as never);
    expect(calls.find((c) => c.path.endsWith("/site/build"))!.body.spec.mode).toBe("scroll");
  });

  it("build_site refuses a frame the agent did not make and the user did not select, and non-site frames", async () => {
    const doc = createCanvasDoc();
    const site = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
    const ad = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 3000, y: 0 }, LOCAL);
    await expect(H.build_site(makeCtx({ canvas: doc }).ctx, { frameId: site, title: "x", pages } as never)).rejects.toThrow(/not selected/);
    await expect(H.build_site(makeCtx({ canvas: doc, selected: [ad] }).ctx, { frameId: ad, title: "x", pages } as never)).rejects.toThrow(/not a site frame/);
    expect(listFrames(doc)).toHaveLength(2);
  });

  it("build_site reuses a selected frame's make and stops at the run cap", async () => {
    const doc = createCanvasDoc();
    const site = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0, makeId: MAKE }, LOCAL);
    const { ctx, calls } = makeCtx({
      canvas: doc,
      selected: [site],
      routes: { [`GET /makes/${MAKE}/site`]: () => [200, state(1, "main", site)], [`POST /makes/${MAKE}/site/build`]: () => [200, { state: state(2), version: version(2) }] },
    });
    for (let i = 0; i < MAKER_RUN_CAPS.siteBuilds; i++) await H.build_site(ctx, { frameId: site, title: "x", pages } as never);
    expect(calls.some((c) => c.path === "/makes")).toBe(false);
    await expect(H.build_site(ctx, { frameId: site, title: "x", pages } as never)).rejects.toThrow(/siteBuilds limit/);
  });

  it("build_site passes the make service's refusal on as a plain error and removes the frame it made", async () => {
    const doc = createCanvasDoc();
    const { ctx } = makeCtx({ canvas: doc, routes: { "POST /makes": () => [501, { error: "" }] } });
    await expect(H.build_site(ctx, { title: "x", pages } as never)).rejects.toThrow(/not available yet/);
    expect(listFrames(doc)).toEqual([]);
  });

  it("build_site refuses a frame whose makeId names another frame's make (audit 2026-12-09)", async () => {
    const doc = createCanvasDoc();
    const site = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0, makeId: MAKE }, LOCAL);
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [site], routes: { [`GET /makes/${MAKE}/site`]: () => [200, state(1, "main", "elsewhere")] } });
    await expect(H.build_site(ctx, { frameId: site, title: "x", pages } as never)).rejects.toThrow(/does not belong to frame/);
    expect(calls.some((c) => c.path.endsWith("/site/build"))).toBe(false);
  });

  it("edit_site refuses a site whose frame is locked, or neither own nor selected (audit 2026-12-09)", async () => {
    const doc = createCanvasDoc();
    const site = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0, makeId: MAKE }, LOCAL);
    const edits = [{ op: "text", page: "index", stashId: "sa1", text: "New" }];
    const routes = { [`GET /makes/${MAKE}/site`]: (): [number, unknown] => [200, state(1, "main", site)] };
    await expect(H.edit_site(makeCtx({ canvas: doc, routes }).ctx, { makeId: MAKE, rev: 1, edits } as never)).rejects.toThrow(/not selected/);
    setLocked(doc, [site], true, LOCAL);
    await expect(H.edit_site(makeCtx({ canvas: doc, selected: [site], routes }).ctx, { makeId: MAKE, rev: 1, edits } as never)).rejects.toThrow(/locked/);
    await expect(H.edit_site(makeCtx({ canvas: createCanvasDoc(), selected: [site], routes }).ctx, { makeId: MAKE, rev: 1, edits } as never)).rejects.toThrow(/has no frame/);
  });

  it("edit_site posts the edits, names the current rev on a conflict, and refuses another canvas's make", async () => {
    const edits = [{ op: "text", page: "index", stashId: "sa1", text: "New" }];
    const doc = createCanvasDoc();
    const site = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0, makeId: MAKE }, LOCAL);
    const { ctx, calls } = makeCtx({
      canvas: doc,
      selected: [site],
      routes: { [`GET /makes/${MAKE}/site`]: () => [200, state(1, "main", site)], [`POST /makes/${MAKE}/site/edit`]: (c) => (c.body.rev === 1 ? [200, { state: state(2), version: version(2) }] : [409, { error: "the site changed", rev: 2 }]) },
    });
    expect(parse(await H.edit_site(ctx, { makeId: MAKE, rev: 1, edits } as never))).toMatchObject({ rev: 2 });
    expect(calls.at(-1)!.body).toEqual({ rev: 1, edits });
    await expect(H.edit_site(ctx, { makeId: MAKE, rev: 5, edits } as never)).rejects.toThrow(/current rev 2/);
    const other = makeCtx({ routes: { [`GET /makes/${MAKE}/site`]: () => [200, state(1, "other")] } });
    await expect(H.edit_site(other.ctx, { makeId: MAKE, rev: 1, edits } as never)).rejects.toThrow(/not on this canvas/);
  });

  it("rebuild_site_section posts one keyed section, with the same authority as edit_site", async () => {
    const doc = createCanvasDoc();
    const site = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0, makeId: MAKE }, LOCAL);
    const input = { makeId: MAKE, rev: 1, key: "hero", html: "<section><h1>New</h1></section>", name: "Intro" };
    const routes = {
      [`GET /makes/${MAKE}/site`]: (): [number, unknown] => [200, state(1, "main", site)],
      [`POST /makes/${MAKE}/site/section`]: (c: { body: { rev: number } }): [number, unknown] => (c.body.rev === 1 ? [200, { state: state(2), version: version(2) }] : [409, { error: "the site changed", rev: 2 }]),
    };
    await expect(H.rebuild_site_section(makeCtx({ canvas: doc, routes }).ctx, input as never)).rejects.toThrow(/not selected/);
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [site], routes });
    expect(parse(await H.rebuild_site_section(ctx, input as never))).toMatchObject({ rev: 2 });
    expect(calls.at(-1)).toMatchObject({ path: `/makes/${MAKE}/site/section`, body: { rev: 1, key: "hero", html: input.html, name: "Intro" } });
    await expect(H.rebuild_site_section(ctx, { ...input, rev: 4 } as never)).rejects.toThrow(/current rev 2/);
  });

  it("refuses outside a canvas chat", async () => {
    const { ctx } = makeCtx();
    ctx.canvas = null;
    await expect(H.build_site(ctx, { title: "x", pages } as never)).rejects.toThrow(/canvas chat/);
  });
});
