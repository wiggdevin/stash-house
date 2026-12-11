/** Site maker agent tools (Maker-D) against a stubbed loopback API and a real Y doc. Spends nothing. */
import { LOCAL, addText, createCanvasDoc, createFrame, getFrame, listFrames, remove, setFrameMake, setLocked } from "@stash/doc";
import { MAKER_RUN_CAPS, SITE_MAKER_PENDING, SITE_MAKER_TOOL_INPUTS } from "@stash/schema";
import { describe, expect, it } from "vitest";
import type { Doc } from "yjs";
import { readConfig } from "../src/config";
import { descriptions, handlers as H } from "../src/maker/site";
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
function makeCtx(opts: { canvas?: Doc; selected?: string[]; siteStart?: { frameId: string; makeId: string | null }; routes?: Record<string, (c: Call) => [number, unknown]> } = {}) {
  const calls: Call[] = [];
  const context = { surface: "canvas", selectedNodeIds: opts.selected ?? [], itemIds: [], ...(opts.siteStart ? { siteStart: opts.siteStart } : {}) };
  const ctx: ToolContext = {
    config: readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify(context) }),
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

  it("build_site's description names the start frame and says when a frame is made (review W1)", () => {
    expect(descriptions.build_site).toMatch(/context\.siteStart[^.]*that frame/);
    expect(descriptions.build_site).toMatch(/With neither it creates a site frame/);
  });

  it("build_site's description: the hero reads at load, what a cue's numbers mean, and refs name only selected items (Q1)", () => {
    const d = descriptions.build_site;
    expect(d).toContain('The hero heading and its main action read at load: in the first act their cue starts at 0 (one value, data-sc-cue="0", stays to the end of the pin).');
    expect(d).toMatch(/data-sc-cue="from \[to \[rampIn \[rampOut\]\]\]" \(1-4 numbers 0\.\.1; one enters and stays, two enter and leave; rampIn, rampOut: fractions of that window;/);
    expect(d).toContain("naming only items the person selected (fonts go in typePair, never in refs)");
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

  it("a start (context.siteStart) with no frameId builds into its frame and makes no other (S2a start card)", async () => {
    const doc = createCanvasDoc();
    const empty = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
    const { ctx, calls } = makeCtx({
      canvas: doc,
      selected: [empty],
      siteStart: { frameId: empty, makeId: null },
      routes: {
        "POST /makes": (c) => [201, { make: make(c.body.frameId) }],
        [`POST /makes/${MAKE}/site/build`]: () => [200, { state: state(1, "main", empty), version: version(1) }],
      },
    });
    const out = parse(await H.build_site(ctx, { title: "Drop", pages } as never));
    expect(out).toMatchObject({ frameId: empty, frameCreated: false });
    expect(listFrames(doc)).toHaveLength(1);
    expect(getFrame(doc, empty)!.makeId).toBe(MAKE);
    expect(calls.find((c) => c.path === "/makes")!.body.frameId).toBe(empty);
    expect(calls.find((c) => c.path.endsWith("/site/build"))!.body.expectRev).toBe(0);
  });

  it("a start whose frame changed after send (locked, built, deleted, given a layer) is refused, never built into a new frame (review B1)", async () => {
    const doc = createCanvasDoc();
    const locked = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
    setLocked(doc, [locked], true, LOCAL);
    const built = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 3000, y: 0, makeId: `m_${"e".repeat(32)}` }, LOCAL);
    const layered = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 6000, y: 0 }, LOCAL);
    addText(doc, { frameId: layered, x: 10, y: 10, width: 200, height: 40, text: "Hi" }, LOCAL);
    const deleted = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 9000, y: 0 }, LOCAL);
    remove(doc, [deleted], LOCAL);
    const before = listFrames(doc).length;
    const routes = {
      "POST /makes": (c: Call): [number, unknown] => [201, { make: make(c.body.frameId) }],
      [`POST /makes/${MAKE}/site/build`]: (): [number, unknown] => [200, { state: state(1), version: version(1) }],
    };
    for (const [frameId, why] of [[locked, /locked/], [built, /has a site now/], [layered, /has layers now/], [deleted, /is gone/]] as const) {
      const { ctx, calls } = makeCtx({ canvas: doc, selected: [frameId], siteStart: { frameId, makeId: null }, routes });
      await expect(H.build_site(ctx, { title: "Drop", pages } as never)).rejects.toThrow(why);
      expect(calls).toEqual([]);
    }
    expect(listFrames(doc)).toHaveLength(before);
    expect(getFrame(doc, locked)!.makeId).toBeNull();
  });

  it("a start refuses a frameId other than its own frame (review B1)", async () => {
    const doc = createCanvasDoc();
    const a = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
    const b = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 3000, y: 0 }, LOCAL);
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [a, b], siteStart: { frameId: a, makeId: null } });
    await expect(H.build_site(ctx, { frameId: b, title: "Drop", pages } as never)).rejects.toThrow(/this start is for frame/);
    expect(calls).toEqual([]);
  });

  it("with no start, a selected empty site frame is not a target: build_site makes a new frame (review W1)", async () => {
    const doc = createCanvasDoc();
    const empty = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
    const { ctx } = makeCtx({ canvas: doc, selected: [empty], routes: { "POST /makes": (c) => [201, { make: make(c.body.frameId) }], [`POST /makes/${MAKE}/site/build`]: () => [200, { state: state(1), version: version(1) }] } });
    const out = parse(await H.build_site(ctx, { title: "Drop", pages } as never));
    expect(out.frameCreated).toBe(true);
    expect(getFrame(doc, empty)!.makeId).toBeNull();
  });

  it("a start accepts the frame's rev-0 draft make (the inspector's Start site) and builds it at rev 0 (review B3)", async () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0, makeId: MAKE }, LOCAL);
    const routes = {
      [`GET /makes/${MAKE}/site`]: (): [number, unknown] => [200, { ...state(0, "main", f), versions: [], pages: [] }],
      [`POST /makes/${MAKE}/site/build`]: (): [number, unknown] => [200, { state: state(1, "main", f), version: version(1) }],
    };
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [f], siteStart: { frameId: f, makeId: MAKE }, routes });
    const out = parse(await H.build_site(ctx, { title: "Drop", pages } as never));
    expect(out).toMatchObject({ frameId: f, frameCreated: false, makeId: MAKE });
    expect(calls.some((c) => c.path === "/makes")).toBe(false);
    expect(calls.find((c) => c.path.endsWith("/site/build"))!.body.expectRev).toBe(0);
    // Built since the send: refused, nothing posted.
    const later = makeCtx({ canvas: doc, selected: [f], siteStart: { frameId: f, makeId: MAKE }, routes: { [`GET /makes/${MAKE}/site`]: () => [200, state(1, "main", f)] } });
    await expect(H.build_site(later.ctx, { title: "Drop", pages } as never)).rejects.toThrow(/has a site now/);
    expect(later.calls.some((c) => c.path.endsWith("/site/build"))).toBe(false);
  });

  it("a refused first build never deletes a make it did not create, nor one another writer built (review B2)", async () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
    // The ensure answered 200: the make already existed (another writer's). The build is refused.
    const existing = makeCtx({
      canvas: doc,
      selected: [f],
      siteStart: { frameId: f, makeId: null },
      routes: { "POST /makes": (c) => [200, { make: make(c.body.frameId) }], [`POST /makes/${MAKE}/site/build`]: () => [409, { error: "the site changed", rev: 1 }] },
    });
    await expect(H.build_site(existing.ctx, { title: "Drop", pages } as never)).rejects.toThrow(/site changed/);
    expect(existing.calls.find((c) => c.path.endsWith("/site/build"))!.body.expectRev).toBe(0);
    expect(existing.calls.some((c) => c.method === "DELETE")).toBe(false);
    // Created here (201), but by the time of the refusal another writer built it (rev 1): kept.
    const raced = makeCtx({
      canvas: doc,
      selected: [f],
      siteStart: { frameId: f, makeId: null },
      routes: { "POST /makes": (c) => [201, { make: make(c.body.frameId) }], [`POST /makes/${MAKE}/site/build`]: () => [409, { error: "the site changed", rev: 1 }], [`GET /makes/${MAKE}/site`]: () => [200, state(1, "main", f)] },
    });
    await expect(H.build_site(raced.ctx, { title: "Drop", pages } as never)).rejects.toThrow(/site changed/);
    expect(raced.calls.some((c) => c.method === "DELETE")).toBe(false);
    // Created here and still untouched at rev 0: deleted.
    const own = makeCtx({
      canvas: doc,
      selected: [f],
      siteStart: { frameId: f, makeId: null },
      routes: { "POST /makes": (c) => [201, { make: make(c.body.frameId) }], [`POST /makes/${MAKE}/site/build`]: () => [422, { error: "bad html" }], [`GET /makes/${MAKE}/site`]: () => [200, { ...state(0, "main", f), versions: [], pages: [] }] },
    });
    await expect(H.build_site(own.ctx, { title: "Drop", pages } as never)).rejects.toThrow(/bad html/);
    expect(own.calls.some((c) => c.method === "DELETE" && c.path === `/makes/${MAKE}`)).toBe(true);
  });

  it("the frame is checked again before linking: a make linked meanwhile is not replaced (review B2)", async () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
    const other = `m_${"f".repeat(32)}`;
    const { ctx } = makeCtx({
      canvas: doc,
      selected: [f],
      siteStart: { frameId: f, makeId: null },
      routes: {
        "POST /makes": (c) => [201, { make: make(c.body.frameId) }],
        [`POST /makes/${MAKE}/site/build`]: () => (setFrameMake(doc, f, other, LOCAL), [200, { state: state(1, "main", f), version: version(1) }]),
      },
    });
    await expect(H.build_site(ctx, { title: "Drop", pages } as never)).rejects.toThrow(/another site was linked/);
    expect(getFrame(doc, f)!.makeId).toBe(other);
  });

  it("build_site puts a new frame in the middle of what the person sees, clear of other frames", async () => {
    const doc = createCanvasDoc();
    createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 8000, y: 4000 }, LOCAL);
    const { ctx } = makeCtx({ canvas: doc, routes: { "POST /makes": (c) => [201, { make: make(c.body.frameId) }], [`POST /makes/${MAKE}/site/build`]: () => [200, { state: state(1), version: version(1) }] } });
    ctx.config = readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: [], visible: { x: 6000, y: 2000, width: 4000, height: 4000 } }) });
    const out = parse(await H.build_site(ctx, { title: "Drop", pages } as never));
    const f = getFrame(doc, out.frameId)!;
    // Frame left/top are centres.
    expect(Math.hypot(f.left - 8000, f.top - 4000)).toBeLessThan(3000);
    const ad = listFrames(doc).find((x) => x.makeType === "ad")!;
    const apart = Math.abs(f.left - ad.left) >= (f.width + ad.width) / 2 || Math.abs(f.top - ad.top) >= (f.height + ad.height) / 2;
    expect(apart).toBe(true);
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
