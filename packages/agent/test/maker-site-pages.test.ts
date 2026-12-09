/**
 * S3a-1 decision 8: the agent learns pages and sections. build_site passes the shared header and footer and returns
 * each page's sections; get_selection shows a selected site frame's pages only when make, canvas and frame all match.
 */
import { createCanvasDoc, createFrame, getFrame, root, setFrameMake, setLocked } from "@stash/doc";
import { SITE_SPEC_KEPT_WARNINGS } from "@stash/schema";
import { describe, expect, it } from "vitest";
import type * as Y from "yjs";
import type { Doc } from "yjs";
import { readConfig } from "../src/config";
import { descriptions, handlers as site } from "../src/maker/site";
import { TOOL_DESCRIPTIONS, TOOL_HANDLERS as H, UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

const MAKE = "m_" + "e".repeat(32);
const NOW = "2026-12-09T00:00:00.000Z";
const base = {
  STASH_API: "http://127.0.0.1:5346/api",
  STASH_SYNC: "ws://127.0.0.1:5347",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
};
const PAGES = [
  { path: "index", title: "Home", file: "index.html" },
  { path: "programs", title: "Programs", file: "programs.html" },
];
const SPEC = {
  title: "Gym",
  lang: "en",
  palette: [],
  fontItemIds: [],
  mode: "static",
  pages: [
    { path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<p>Secret hero text</p>" }] },
    { path: "programs", title: "Programs", sections: [{ key: "plans", name: "Plans", html: "<p>x</p>" }, { name: "Loose", html: "<p>y</p>" }] },
  ],
  header: { html: "<header><nav><a href=\"index\">Home</a></nav></header>" },
};
const version = (rev: number) => ({ rev, kind: "build", createdAt: NOW, note: "Built 2 pages", pages: PAGES, bytes: 10, fromRev: null, warnings: [], source: "spec" });
const state = (o: { rev?: number; canvasId?: string; frameId: string; makeId?: string }) => ({
  makeId: o.makeId ?? MAKE,
  title: "Gym",
  canvasId: o.canvasId ?? "main",
  frameId: o.frameId,
  rev: o.rev ?? 1,
  pages: o.rev === 0 ? [] : PAGES,
  versions: o.rev === 0 ? [] : [version(o.rev ?? 1)],
  spec: o.rev === 0 ? null : SPEC,
  lastExport: null,
});

type Call = { path: string; method: string; body: any };
function makeCtx(canvas: Doc, selected: string[], routes: Record<string, (c: Call) => [number, unknown]>) {
  const calls: Call[] = [];
  const ctx: ToolContext = {
    config: readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: selected, itemIds: [] }) }),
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
  return { ctx, calls };
}
const parse = (s: unknown) => {
  expect(String(s).startsWith(UNTRUSTED_PREFIX)).toBe(true);
  return JSON.parse(String(s).slice(UNTRUSTED_PREFIX.length + 1));
};
const siteFrame = (doc: Doc, makeId: string | null = MAKE) => {
  const id = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Gym", x: 0, y: 0 }, "local-user");
  if (makeId) setFrameMake(doc, id, makeId, "local-user");
  return id;
};
const WANT = {
  makeId: MAKE,
  rev: 1,
  pages: [
    { path: "index", title: "Home", sections: [{ key: "hero", name: "Hero" }] },
    { path: "programs", title: "Programs", sections: [{ key: "plans", name: "Plans" }, { key: null, name: "Loose" }] },
  ],
};

describe("build_site with pages, a shared header and footer (decision 6, 8)", () => {
  it("passes header and footer to the build route and returns each page's sections from the stored (canonical) spec", async () => {
    const doc = createCanvasDoc();
    const f = siteFrame(doc);
    const { ctx, calls } = makeCtx(doc, [f], {
      [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: f, rev: 0 })],
      [`POST /makes/${MAKE}/site/build`]: () => [200, { state: state({ frameId: f }), version: version(1) }],
    });
    const input = {
      title: "Gym",
      frameId: f,
      // The tool result follows the stored spec: "home" became "index" there.
      pages: [
        { path: "home", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<p>a</p>" }] },
        { path: "programs", title: "Programs", sections: [{ key: "plans", name: "Plans", html: "<p>b</p>" }] },
      ],
      header: { html: "<header><nav><a href=\"home\">Home</a></nav></header>" },
      footer: { html: "<footer><p>f</p></footer>" },
    };
    const out = parse(await site.build_site(ctx, input as never));
    const sent = calls.find((c) => c.path.endsWith("/site/build"))!.body;
    expect(sent.spec.header).toEqual(input.header);
    expect(sent.spec.footer).toEqual(input.footer);
    expect(out.pages).toEqual([
      { path: "index", title: "Home", preview: `/makes/site/${MAKE}/1/index.html`, sections: [{ key: "hero", name: "Hero" }] },
      { path: "programs", title: "Programs", preview: `/makes/site/${MAKE}/1/programs.html`, sections: [{ key: "plans", name: "Plans" }, { key: null, name: "Loose" }] },
    ]);
  });
});

describe("S3b-1 decision 13: build_site over a built site sends the rev it read", () => {
  it("sends expectRev = the make's current rev when the frame's site is already built", async () => {
    const doc = createCanvasDoc();
    const f = siteFrame(doc);
    const { ctx, calls } = makeCtx(doc, [f], {
      [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: f, rev: 3 })],
      [`POST /makes/${MAKE}/site/build`]: () => [200, { state: state({ frameId: f, rev: 4 }), version: version(4) }],
    });
    await site.build_site(ctx, { title: "Gym", frameId: f, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<p>a</p>" }] }] } as never);
    expect(calls.find((c) => c.path.endsWith("/site/build"))!.body.expectRev).toBe(3);
  });

  it("fix-B5: sends expectRev 0 when the frame's make is not built yet (rev 0, not a start)", async () => {
    const doc = createCanvasDoc();
    const f = siteFrame(doc);
    const { ctx, calls } = makeCtx(doc, [f], {
      [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: f, rev: 0 })],
      [`POST /makes/${MAKE}/site/build`]: () => [200, { state: state({ frameId: f, rev: 1 }), version: version(1) }],
    });
    await site.build_site(ctx, { title: "Gym", frameId: f, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<p>a</p>" }] }] } as never);
    expect(calls.find((c) => c.path.endsWith("/site/build"))!.body.expectRev).toBe(0);
  });

  it("a 409 has_targeted_changes refusal comes back as an error that names edit_site and rebuild_site_section", async () => {
    const doc = createCanvasDoc();
    const f = siteFrame(doc);
    const message = "This site has 1 targeted change since its last build, and a full build from a different description would replace it. Use edit_site or rebuild_site_section to change the site; the person can replace the whole site from the site's own actions.";
    const { ctx } = makeCtx(doc, [f], {
      [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: f, rev: 2 })],
      [`POST /makes/${MAKE}/site/build`]: () => [409, { error: message, rev: 2, code: "has_targeted_changes" }],
    });
    await expect(site.build_site(ctx, { title: "Gym", frameId: f, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<p>a</p>" }] }] } as never)).rejects.toThrow(/edit_site or rebuild_site_section/);
  });
});

describe("get_selection shows a selected site's pages only for a true binding (decision 8)", () => {
  it("lists rev, pages and sections for a selected site frame whose make, canvas and frame all match", async () => {
    const doc = createCanvasDoc();
    const f = siteFrame(doc);
    const { ctx } = makeCtx(doc, [f], { [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: f })] });
    const sel = parse(await H.get_selection(ctx, {}));
    expect(sel.selectedFrames[0].site).toEqual(WANT);
    expect(sel.selectedFrames[0].makeId).toBe(MAKE);
  });

  const hidden = (sel: any, doc: Doc, f: string) => {
    const shown = sel.selectedFrames.find((x: { id: string }) => x.id === f);
    expect(shown.site).toBeUndefined();
    // Fix batch BLOCK 2: an unverified binding shows no make id either.
    expect(shown).not.toHaveProperty("makeId");
    expect(JSON.stringify(sel)).not.toContain(String(getFrame(doc, f)?.makeId ?? "no make id"));
    const text = JSON.stringify(sel);
    expect(text).not.toContain("Programs");
    expect(text).not.toContain("hero");
    expect(text).not.toContain("not on this canvas");
    expect(getFrame(doc, f)).toBeTruthy();
  };

  it("shows nothing for a binding forged to another frame on the same canvas", async () => {
    const doc = createCanvasDoc();
    const real = siteFrame(doc, null);
    const forged = siteFrame(doc);
    const { ctx } = makeCtx(doc, [forged], { [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: real })] });
    hidden(parse(await H.get_selection(ctx, {})), doc, forged);
  });

  it("shows nothing for a make on another canvas", async () => {
    const doc = createCanvasDoc();
    const f = siteFrame(doc);
    const { ctx } = makeCtx(doc, [f], { [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: f, canvasId: "other" })] });
    hidden(parse(await H.get_selection(ctx, {})), doc, f);
  });

  it("shows nothing for an answer about another make", async () => {
    const doc = createCanvasDoc();
    const f = siteFrame(doc);
    const { ctx } = makeCtx(doc, [f], { [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: f, makeId: "m_" + "f".repeat(32) })] });
    hidden(parse(await H.get_selection(ctx, {})), doc, f);
  });

  it("shows nothing for a locked frame (and does not ask the API)", async () => {
    const doc = createCanvasDoc();
    const f = siteFrame(doc);
    setLocked(doc, [f], true, "local-user");
    const { ctx, calls } = makeCtx(doc, [f], { [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: f })] });
    hidden(parse(await H.get_selection(ctx, {})), doc, f);
    expect(calls.filter((c) => c.path.includes("/site"))).toEqual([]);
  });

  it("shows nothing, and no error text, when the API refuses", async () => {
    const doc = createCanvasDoc();
    const f = siteFrame(doc);
    const { ctx } = makeCtx(doc, [f], { [`GET /makes/${MAKE}/site`]: () => [403, { error: `make ${MAKE} belongs to someone else` }] });
    const sel = parse(await H.get_selection(ctx, {}));
    hidden(sel, doc, f);
    expect(JSON.stringify(sel)).not.toContain("someone else");
  });

  it("shows nothing when the frame is bound to another make while the answer is in flight", async () => {
    const doc = createCanvasDoc();
    const f = siteFrame(doc);
    const { ctx } = makeCtx(doc, [f], {
      [`GET /makes/${MAKE}/site`]: () => {
        setFrameMake(doc, f, "m_" + "9".repeat(32), "local-user");
        return [200, state({ frameId: f })];
      },
    });
    hidden(parse(await H.get_selection(ctx, {})), doc, f);
  });
});

describe("fix batch: get_selection binding checks (BLOCK 1, 2; WARN Google mode)", () => {
  const hiddenSite = (sel: any, f: string, makeId: string) => {
    const shown = sel.selectedFrames.find((x: { id: string }) => x.id === f) ?? sel.selectedFrames[0];
    expect(shown.site).toBeUndefined();
    expect(shown).not.toHaveProperty("makeId");
    expect(JSON.stringify(sel)).not.toContain(makeId);
  };

  it("a malformed make id on the frame never reaches an API path and is not shown", async () => {
    const doc = createCanvasDoc();
    const bad = "../../items/x?y=1";
    const f = siteFrame(doc, bad);
    const { ctx, calls } = makeCtx(doc, [f], {});
    hiddenSite(parse(await H.get_selection(ctx, {})), f, bad);
    expect(calls).toEqual([]);
  });

  it("a frame whose own id differs from the selected id is not trusted (no request, no make id)", async () => {
    const doc = createCanvasDoc();
    const f = siteFrame(doc);
    (root(doc, "artboards").get(f) as Y.Map<unknown>).set("id", "frame-elsewhere");
    const { ctx, calls } = makeCtx(doc, [f], { [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: f })] });
    hiddenSite(parse(await H.get_selection(ctx, {})), f, MAKE);
    expect(calls.filter((c) => c.path.includes("/site"))).toEqual([]);
  });

  it("checks the binding again after the item fetches: a frame rebound meanwhile shows no site and no make id", async () => {
    const doc = createCanvasDoc();
    const f = siteFrame(doc);
    const other = "m_" + "8".repeat(32);
    const { ctx } = makeCtx(doc, [f], {
      [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: f })],
      "GET /items/it_1": () => {
        setFrameMake(doc, f, other, "local-user");
        return [404, { error: "gone" }];
      },
    });
    ctx.config = { ...ctx.config, context: { ...ctx.config.context, itemIds: ["it_1"] } };
    const sel = parse(await H.get_selection(ctx, {}));
    hiddenSite(sel, f, MAKE);
    expect(JSON.stringify(sel)).not.toContain(other);
  });

  it("in Google mode skips site enrichment: no maker request, no make id", async () => {
    const doc = createCanvasDoc();
    const f = siteFrame(doc);
    const { ctx, calls } = makeCtx(doc, [f], { [`GET /makes/${MAKE}/site`]: () => [200, state({ frameId: f })] });
    ctx.config = { ...ctx.config, mode: "google" };
    hiddenSite(parse(await H.get_selection(ctx, {})), f, MAKE);
    expect(calls).toEqual([]);
  });

  it("keeps the make id of a non-site frame as before", async () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Ad", x: 0, y: 0 }, "local-user");
    setFrameMake(doc, f, MAKE, "local-user");
    const { ctx } = makeCtx(doc, [f], {});
    expect(parse(await H.get_selection(ctx, {})).selectedFrames[0].makeId).toBe(MAKE);
  });
});

describe("fix batch: page sections matched by path, withheld when unverifiable (WARN)", () => {
  const select = async (st: unknown) => {
    const doc = createCanvasDoc();
    const f = siteFrame(doc);
    const { ctx } = makeCtx(doc, [f], { [`GET /makes/${MAKE}/site`]: () => [200, { ...(st as object), frameId: f }] });
    return parse(await H.get_selection(ctx, {})).selectedFrames[0].site;
  };

  it("matches sections to pages by path, not by position", async () => {
    const st = state({ frameId: "x" });
    const site = await select({ ...st, spec: { ...SPEC, pages: [SPEC.pages[1], SPEC.pages[0]] } });
    expect(site.pages).toEqual(WANT.pages);
  });

  it("withholds the section list of a page the stored spec does not have", async () => {
    const st = state({ frameId: "x" });
    const site = await select({ ...st, spec: { ...SPEC, pages: [SPEC.pages[0]] } });
    expect(site.pages[0].sections).toEqual(WANT.pages[0]!.sections);
    expect(site.pages[1].sections).toBeNull();
  });

  it("withholds every section list after a restore that kept the current spec (old version without provenance), also after a later edit", async () => {
    const st = state({ frameId: "x", rev: 3 });
    const versions = [
      version(1),
      { ...version(2), kind: "restore", fromRev: 1, warnings: [SITE_SPEC_KEPT_WARNINGS[0]] },
      { ...version(3), kind: "edit" },
    ];
    const site = await select({ ...st, versions });
    expect(site.pages.map((p: { sections: unknown }) => p.sections)).toEqual([null, null]);
  });

  it("keeps the section lists after a restore with provenance of a verified build", async () => {
    const st = state({ frameId: "x", rev: 2 });
    const site = await select({ ...st, versions: [version(1), { ...version(2), kind: "restore", fromRev: 1 }] });
    expect(site.pages).toEqual(WANT.pages);
  });
});

describe("descriptions tell the agent about pages (decision 8, 9)", () => {
  it("build_site states the page rules", () => {
    const d = descriptions.build_site;
    expect(d).toMatch(/one page unless/i);
    expect(d).toMatch(/at most six/i);
    expect(d).toMatch(/home page is "index"/i);
    expect(d).toMatch(/short lower-case/i);
    expect(d).toMatch(/site-unique key/i);
    expect(d).toMatch(/header[^.]*links? (to )?every page/i);
    expect(d).toMatch(/footer/i);
    expect(d).toMatch(/#anchor-/);
    expect(d).toMatch(/stable section containers?/i);
    expect(d).toMatch(/pages\[\]\.sections\[\]\.key/);
  });

  it("rebuild_site_section's description matches what build_site and get_selection return", () => {
    expect(descriptions.rebuild_site_section).toMatch(/build_site's pages\[\]\.sections\[\]\.key/);
    expect(descriptions.rebuild_site_section).toMatch(/get_selection/);
    expect(descriptions.rebuild_site_section).toMatch(/any page/i);
    expect(TOOL_DESCRIPTIONS.get_selection).toMatch(/site frame[^.]*pages/i);
  });
});
