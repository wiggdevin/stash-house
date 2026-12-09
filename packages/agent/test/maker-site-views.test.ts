/**
 * S3a-2a page-view frames in the agent tools. A view is presentation only: build_site, export_frame and save_make never
 * mint or rebind a make for one (decision 9); every site write checks the make's owner frame, never the selected view
 * (decision 15); get_selection shows a view's page and verified owner id as untrusted data and nothing else (16).
 */
import { createCanvasDoc, createFrame, setLocked, showSitePages } from "@stash/doc";
import { describe, expect, it } from "vitest";
import type { Doc } from "yjs";
import { readConfig } from "../src/config";
import { handlers as site } from "../src/maker/site";
import { TOOL_HANDLERS as H, UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

const MAKE = "m_" + "e".repeat(32);
const NOW = "2026-12-09T00:00:00.000Z";
const PAGES = [
  { path: "index", title: "Home", file: "index.html" },
  { path: "programs", title: "Programs", file: "programs.html" },
  { path: "contact", title: "Contact", file: "contact.html" },
];
const version = (rev: number) => ({ rev, kind: "build", createdAt: NOW, note: "Built 3 pages", pages: PAGES, bytes: 10, fromRev: null, warnings: [], source: "spec" });
const state = (o: { frameId: string; canvasId?: string; makeId?: string; pages?: typeof PAGES }) => ({
  makeId: o.makeId ?? MAKE,
  title: "Gym",
  canvasId: o.canvasId ?? "main",
  frameId: o.frameId,
  rev: 1,
  pages: o.pages ?? PAGES,
  versions: [version(1)],
  spec: null,
  lastExport: null,
});

type Call = { path: string; method: string; body: any };
function makeCtx(canvas: Doc, selected: string[], routes: Record<string, (c: Call) => [number, unknown]> = {}, mode?: "google") {
  const calls: Call[] = [];
  const ctx: ToolContext = {
    config: readConfig({
      STASH_API: "http://127.0.0.1:5346/api",
      STASH_SYNC: "ws://127.0.0.1:5347",
      STASH_AGENT_NAME: "chat",
      STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
      STASH_AGENT_RUN: "r_" + "c".repeat(32),
      STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: selected, itemIds: [] }),
    }),
    canvas,
    budget: { generations: 0, removals: 0 },
    async api(path, init) {
      const c: Call = { path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(c);
      const r = routes[`${c.method} ${path}`];
      if (!r) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      const [status, body] = r(c);
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    },
  };
  if (mode) ctx.config = { ...ctx.config, mode };
  return { ctx, calls };
}
const parse = (s: unknown) => {
  expect(String(s).startsWith(UNTRUSTED_PREFIX)).toBe(true);
  return JSON.parse(String(s).slice(UNTRUSTED_PREFIX.length + 1));
};

/** An owner site frame (made by `by`) with its two page views. */
function siteWithViews(by: "local-user" | "agent:chat" = "local-user") {
  const doc = createCanvasDoc();
  const owner = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Gym", x: 0, y: 0, makeId: MAKE }, by);
  const [programs, contact] = showSitePages(doc, owner, PAGES, "local-user");
  return { doc, owner, programs: programs!, contact: contact! };
}
const edits = [{ op: "text", page: "programs", stashId: "sa1", text: "New" }];

describe("a page view never mints or rebinds a make (decision 9)", () => {
  it("build_site into a view is refused and calls nothing", async () => {
    const { doc, programs } = siteWithViews();
    const { ctx, calls } = makeCtx(doc, [programs]);
    const pages = [{ path: "index", title: "Home", sections: [{ html: "<p>x</p>" }] }];
    await expect(site.build_site(ctx, { title: "Gym", frameId: programs, pages } as never)).rejects.toThrow(/page view.*site's own frame/);
    expect(calls).toEqual([]);
  });

  it("export_frame and save_make of a view are refused; no POST /makes", async () => {
    const { doc, programs } = siteWithViews();
    const a = makeCtx(doc, [programs]);
    await expect(H.export_frame(a.ctx, { frameId: programs, format: "png" })).rejects.toThrow(/page view.*site's own frame/);
    const b = makeCtx(doc, [programs]);
    await expect(H.save_make(b.ctx, { frameId: programs })).rejects.toThrow(/page view.*site's own frame/);
    expect([...a.calls, ...b.calls].filter((c) => c.method === "POST")).toEqual([]);
  });
});

describe("refusals name no unverified owner (fix batch W1)", () => {
  it("a front-most frame with the same make is never named as the owner in a view refusal", async () => {
    const { doc, programs } = siteWithViews();
    const decoy = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Decoy", x: 0, y: 4000, makeId: MAKE }, "local-user");
    const pages = [{ path: "index", title: "Home", sections: [{ html: "<p>x</p>" }] }];
    const msgs: string[] = [];
    for (const run of [
      () => site.build_site(makeCtx(doc, [programs]).ctx, { title: "Gym", frameId: programs, pages } as never),
      () => H.export_frame(makeCtx(doc, [programs]).ctx, { frameId: programs, format: "png" }),
      () => H.save_make(makeCtx(doc, [programs]).ctx, { frameId: programs }),
    ]) msgs.push(await run().then(() => "resolved", (e: Error) => e.message));
    for (const m of msgs) {
      expect(m).toMatch(/page view/);
      expect(m).not.toContain(decoy);
      expect(m).not.toContain("Decoy");
    }
  });
});

describe("site writes check the owner frame, never the selected view (decision 15)", () => {
  const routes = (owner: string) => ({
    [`GET /makes/${MAKE}/site`]: (): [number, unknown] => [200, state({ frameId: owner })],
    [`POST /makes/${MAKE}/site/edit`]: (): [number, unknown] => [200, { state: state({ frameId: owner }), version: version(2) }],
    [`POST /makes/${MAKE}/site/section`]: (): [number, unknown] => [200, { state: state({ frameId: owner }), version: version(2) }],
  });

  it("a selected view does not stand in for a person-made owner: refused, the owner named", async () => {
    const { doc, owner, programs } = siteWithViews("local-user");
    const { ctx, calls } = makeCtx(doc, [programs], routes(owner));
    await expect(site.edit_site(ctx, { makeId: MAKE, rev: 1, edits } as never)).rejects.toThrow(new RegExp(`not selected.*${owner}`));
    await expect(site.rebuild_site_section(ctx, { makeId: MAKE, rev: 1, key: "hero", html: "<section><h1>x</h1></section>" } as never)).rejects.toThrow(new RegExp(owner));
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("an agent-made owner may be edited from a view pick; locking the owner refuses it", async () => {
    const { doc, owner, programs } = siteWithViews("agent:chat");
    const { ctx } = makeCtx(doc, [programs], routes(owner));
    expect(parse(await site.edit_site(ctx, { makeId: MAKE, rev: 1, edits } as never))).toMatchObject({ rev: 2 });
    setLocked(doc, [owner], true, "local-user");
    await expect(site.edit_site(ctx, { makeId: MAKE, rev: 1, edits } as never)).rejects.toThrow(/locked/);
  });

  it("a make whose recorded frame is a view (forged) is refused", async () => {
    const { doc, programs } = siteWithViews("agent:chat");
    const { ctx } = makeCtx(doc, [programs], { [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: programs })] });
    await expect(site.edit_site(ctx, { makeId: MAKE, rev: 1, edits } as never)).rejects.toThrow(/has no frame/);
  });
});

describe("get_selection for a selected view (decision 16)", () => {
  it("reports the view's page path and the verified owner id, inside the untrusted wrapper", async () => {
    const { doc, owner, programs } = siteWithViews();
    const { ctx } = makeCtx(doc, [programs], { [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: owner })] });
    const sel = parse(await H.get_selection(ctx, {}));
    const f = sel.selectedFrames[0];
    expect(f.pageView).toEqual({ path: "programs", ownerFrameId: owner });
    expect(f.makeId).toBe(MAKE);
    // No pages, sections or authority beyond the binding.
    expect(f.site).toBeUndefined();
  });

  const hidden = (sel: any) => {
    const f = sel.selectedFrames[0];
    expect(f.pageView).toBeUndefined();
    expect(f).not.toHaveProperty("makeId");
    expect(JSON.stringify(sel)).not.toContain(MAKE);
  };

  it("reports nothing when the page is not in the current revision", async () => {
    const { doc, owner, contact } = siteWithViews();
    const { ctx } = makeCtx(doc, [contact], { [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: owner, pages: PAGES.slice(0, 2) })] });
    hidden(parse(await H.get_selection(ctx, {})));
  });

  it("reports nothing when the owner frame is gone, on another canvas, or the answer is for another make", async () => {
    const a = siteWithViews();
    hidden(parse(await H.get_selection(makeCtx(a.doc, [a.programs], { [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: "gone" })] }).ctx, {})));
    hidden(parse(await H.get_selection(makeCtx(a.doc, [a.programs], { [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: a.owner, canvasId: "other" })] }).ctx, {})));
    hidden(parse(await H.get_selection(makeCtx(a.doc, [a.programs], { [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: a.owner, makeId: "m_" + "f".repeat(32) })] }).ctx, {})));
  });

  it("asks nothing and reports nothing in Google mode", async () => {
    const { doc, owner, programs } = siteWithViews();
    const { ctx, calls } = makeCtx(doc, [programs], { [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: owner })] }, "google");
    hidden(parse(await H.get_selection(ctx, {})));
    expect(calls.filter((c) => c.path.includes("/site"))).toEqual([]);
  });
});

describe("stale guards: the live frame is read again after each await (fix batch B2)", () => {
  const make = (frameId: string, rev = 0) => ({ id: MAKE, canvasId: "main", frameId, makeType: "site", title: "Gym", rev, spec: null, madeFrom: [], outputs: [], status: "draft", itemId: null, createdAt: NOW, updatedAt: NOW });
  const becomeView = (doc: Doc, id: string) => (doc.getMap("artboards").get(id) as import("yjs").Map<unknown>).set("sitePage", "programs");
  const posts = (calls: Call[]) => calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`);

  it("export_frame: a peer turns the frame into a view during the flush; no make, no export", async () => {
    const { doc, owner } = siteWithViews("agent:chat");
    const { ctx, calls } = makeCtx(doc, [owner], { [`GET /makes/${MAKE}`]: () => [200, { make: make(owner, 1) }] });
    ctx.flush = async () => {
      becomeView(doc, owner);
    };
    await expect(H.export_frame(ctx, { frameId: owner, format: "png" })).rejects.toThrow(/page view/);
    expect(posts(calls)).toEqual([]);
  });

  it("save_make: a peer turns the frame into a view while the make lookup is pending; no save", async () => {
    const { doc, owner } = siteWithViews("agent:chat");
    const { ctx, calls } = makeCtx(doc, [owner], { [`GET /makes/${MAKE}`]: () => (becomeView(doc, owner), [200, { make: make(owner, 1) }]) });
    await expect(H.save_make(ctx, { frameId: owner })).rejects.toThrow(/page view/);
    expect(posts(calls)).toEqual([]);
  });

  it("build_site: a peer turns the frame into a view while the create is pending; no build, the draft is dropped", async () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "New", x: 0, y: 0 }, "local-user");
    const { ctx, calls } = makeCtx(doc, [frame], {
      "POST /makes": () => (becomeView(doc, frame), [201, { make: make(frame) }]),
      [`GET /makes/${MAKE}/site`]: () => [200, { ...state({ frameId: frame }), rev: 0, versions: [] }],
      [`DELETE /makes/${MAKE}`]: () => [200, {}],
    });
    const pages = [{ path: "index", title: "Home", sections: [{ html: "<p>x</p>" }] }];
    await expect(site.build_site(ctx, { title: "Gym", frameId: frame, pages } as never)).rejects.toThrow(/page view/);
    expect(posts(calls)).toEqual(["POST /makes", `DELETE /makes/${MAKE}`]);
  });

  it("build_site: a peer turns the frame into a view while the build is pending; the link refuses it by name", async () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "New", x: 0, y: 0 }, "local-user");
    const { ctx } = makeCtx(doc, [frame], {
      "POST /makes": () => [201, { make: make(frame) }],
      [`POST /makes/${MAKE}/site/build`]: () => (becomeView(doc, frame), [200, { state: state({ frameId: frame }), version: version(1) }]),
    });
    const pages = [{ path: "index", title: "Home", sections: [{ html: "<p>x</p>" }] }];
    await expect(site.build_site(ctx, { title: "Gym", frameId: frame, pages } as never)).rejects.toThrow(/page view/);
    expect((doc.getMap("artboards").get(frame) as import("yjs").Map<unknown>).get("makeId")).not.toBe(MAKE);
  });
});

describe("get_selection binds only a site frame that is not a view, by the presentation rule (fix batch W6)", () => {
  const hidden = (sel: any) => {
    const f = sel.selectedFrames[0];
    expect(f.pageView).toBeUndefined();
    expect(f.site).toBeUndefined();
    expect(f).not.toHaveProperty("makeId");
    expect(JSON.stringify(sel)).not.toContain(MAKE);
  };

  it("a selected site frame that becomes a view during the state fetch reports nothing", async () => {
    const { doc, owner } = siteWithViews("agent:chat");
    const { ctx } = makeCtx(doc, [owner], {
      [`GET /makes/${MAKE}/site`]: () => {
        (doc.getMap("artboards").get(owner) as import("yjs").Map<unknown>).set("sitePage", "programs");
        return [200, state({ frameId: owner })];
      },
    });
    hidden(parse(await H.get_selection(ctx, {})));
  });

  it("a view reports nothing when its page has no canonical file or the make has no built rev", async () => {
    const a = siteWithViews();
    const odd = PAGES.map((p) => (p.path === "programs" ? { ...p, file: "programs-old.html" } : p));
    hidden(parse(await H.get_selection(makeCtx(a.doc, [a.programs], { [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: a.owner, pages: odd })] }).ctx, {})));
    hidden(parse(await H.get_selection(makeCtx(a.doc, [a.programs], { [`GET /makes/${MAKE}/site`]: () => [200, { ...state({ frameId: a.owner }), rev: 0 }] }).ctx, {})));
  });
});
