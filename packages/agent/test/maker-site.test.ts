import { addText, createCanvasDoc, createFrame, createUndoManager, getFrame, listFrames, LOCAL, remove, root, setFrameMake, setLocked, showSitePages, uuidv7 } from "@stash/doc";
import { z } from "zod";
import { AGENT_ACTIVE_TOOL_NAMES, AGENT_TOOL_INPUTS, CANVAS_WRITE_TOOLS, MAKER_RUN_CAPS, SITE_ALLOWED_TAGS, SITE_CLASS_TOKEN_MAX, SITE_MAKER_PENDING, SITE_MAKER_TOOL_INPUTS, SITE_REVIEW_VIEWS, SITE_SPEC_KEPT_WARNINGS } from "@stash/schema";
import { describe, expect, it } from "vitest";
import type * as Y from "yjs";
import type { Doc } from "yjs";
import { builtHere, descriptions, handlers as site } from "../src/maker/site";
import { registeredTools } from "../src/mcp-main";
import { TOOL_DESCRIPTIONS, TOOL_HANDLERS as H } from "../src/tools";
import { MAKE_D as MAKE, MAKE_E as COPY, makeSiteFrame, makeTestCtx, parseUntrusted as parse, siteMake, siteState, siteVersion, type RouteFn } from "./helpers";

type FrameNode = NonNullable<ReturnType<typeof getFrame>>;
const AGENT = "agent:chat";
const pages = [{ path: "index", title: "Home", sections: [{ html: '<section class="p-8"><h1>Hi</h1></section>' }] }];
const TWO_PAGES = [{ path: "index", title: "Home", file: "index.html" }, { path: "programs", title: "Programs", file: "programs.html" }];
const THREE_PAGES = [...TWO_PAGES, { path: "contact", title: "Contact", file: "contact.html" }];
const SPEC = {
  title: "Gym", lang: "en", palette: [], fontItemIds: [], mode: "static",
  pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<p>Secret hero text</p>" }] }, { path: "programs", title: "Programs", sections: [{ key: "plans", name: "Plans", html: "<p>x</p>" }, { name: "Loose", html: "<p>y</p>" }] }],
  header: { html: '<header><nav><a href="index">Home</a></nav></header>' },
};
const WANT = { makeId: MAKE, rev: 1, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero" }] }, { path: "programs", title: "Programs", sections: [{ key: "plans", name: "Plans" }, { key: null, name: "Loose" }] }] };
const buildRoutes = (frameId?: string): Record<string, RouteFn> => ({ "POST /makes": (c) => [201, { make: siteMake(c.body.frameId) }], [`POST /makes/${MAKE}/site/build`]: () => [200, { state: siteState({ rev: 1, frameId: frameId ?? "f" }), version: siteVersion(1) }] });
const sf = (d: Doc, x: number, extra: object = {}) => createFrame(d, { makeType: "site", presetId: "site-desktop", x, y: 0, ...extra }, LOCAL);
const siteCall = (d: Doc, f: string, routes: Record<string, RouteFn> = {}, extra: Parameters<typeof makeTestCtx>[0] = {}) => makeTestCtx({ canvas: d, selected: [f], routes, ...extra });

describe("site maker: build, edit and section rebuild", () => {
  it("active descriptions, build_site creation, mode, header/footer & multi-page output", async () => {
    expect(SITE_MAKER_PENDING).toEqual([]);
    const d = descriptions.build_site;
    for (const re of [/context\.siteStart[^.]*that frame/, /With neither it creates a site frame/, /data-sc-cue="from \[to \[rampIn \[rampOut\]\]\]" \(1-4 numbers 0\.\.1; one enters and stays, two enter and leave; rampIn, rampOut: fractions of that window;/, /one page unless/i, /at most six/i, /home page is "index"/i, /short lower-case/i, /site-unique key/i, /header[^.]*links? (to )?every page/i, /footer/i, /#anchor-/, /stable section containers?/i, /pages\[\]\.sections\[\]\.key/]) expect(d).toMatch(re);
    expect(d).toContain('The hero heading and its main action read at load: in the first act their cue starts at 0 (one value, data-sc-cue="0", stays to the end of the pin).');
    expect(d).toContain("naming only selected items, or with none selected items on this canvas (fonts go in typePair, never in refs)");
    expect(d).toContain("at most one entry takes palette, and palette.from, when set, names it");
    // what the sanitizer strips is said before it is sent, from the sanitizer's own list and limit
    type Field = { description?: string; const?: string; properties?: Record<string, Field>; items?: Field; anyOf?: Field[]; oneOf?: Field[] };
    const fields = (tool: "build_site" | "change_site" | "rebuild_site_section") => (z.toJSONSchema(AGENT_TOOL_INPUTS[tool], { io: "input" }) as Field).properties!;
    const build = fields("build_site"), items = fields("change_site").ops!.items!, limit = `a class name has at most ${SITE_CLASS_TOKEN_MAX} characters`;
    const op = (name: string) => (items.anyOf ?? items.oneOf)!.find((o) => o.properties!.op!.const === name)!.properties!;
    const section = build.pages!.items!.properties!.sections!.items!.properties!.html!;
    expect(section.description).toContain(`tags kept: ${SITE_ALLOWED_TAGS.join(" ")}. svg is removed`);
    for (const field of [section, build.header!.properties!.html!, build.footer!.properties!.html!, op("section").html!, op("insert").html!, op("class").add!, fields("rebuild_site_section").html!]) expect(field.description).toContain(limit);
    for (const re of [/build_site's pages\[\]\.sections\[\]\.key/, /get_selection/, /any page/i]) expect(descriptions.rebuild_site_section).toMatch(re);
    expect(TOOL_DESCRIPTIONS.get_selection).toMatch(/site frame[^.]*pages/i);

    const doc = createCanvasDoc(), c1 = makeTestCtx({ canvas: doc, routes: buildRoutes() });
    const out = parse(await site.build_site(c1.ctx, { title: "Drop", pages } as never));
    expect(getFrame(doc, out.frameId)).toMatchObject({ makeType: "site", makeId: MAKE, createdBy: AGENT });
    expect(out).toMatchObject({ makeId: MAKE, rev: 1, frameCreated: true });
    expect(out.pages[0].preview).toBe(`/makes/site/${MAKE}/1/index.html`);
    expect(out.sitePageHref).toBe(`/makes/site/${MAKE}`);
    expect(TOOL_DESCRIPTIONS.ui_command).toContain("/makes/site/<makeId>");
    expect(c1.calls.find((c) => c.path.endsWith("/site/build"))!.body).toMatchObject({ source: "spec", expectRev: 0, spec: { title: "Drop", palette: [], fontItemIds: [], pages, mode: "static" } });

    const mode = SITE_MAKER_TOOL_INPUTS.build_site.shape.mode;
    expect([mode.parse("scroll"), mode.parse(undefined), mode.safeParse("video").success]).toEqual(["scroll", undefined, false]);
    const m = makeTestCtx({ routes: buildRoutes() });
    await site.build_site(m.ctx, { title: "Drop", pages, mode: "scroll" } as never);
    expect(m.calls.find((c) => c.path.endsWith("/site/build"))!.body.spec.mode).toBe("scroll");

    const { doc: d2, frame: f } = makeSiteFrame();
    const p2 = siteCall(d2, f, { [`GET /makes/${MAKE}/site`]: () => [200, siteState({ frameId: f, rev: 0 })], [`POST /makes/${MAKE}/site/build`]: () => [200, { state: siteState({ frameId: f, pages: TWO_PAGES, spec: SPEC }), version: siteVersion(1, "build", TWO_PAGES) }] });
    const input = { title: "Gym", frameId: f, pages: [{ path: "home", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<p>a</p>" }] }, { path: "programs", title: "Programs", sections: [{ key: "plans", name: "Plans", html: "<p>b</p>" }] }], header: { html: '<header><nav><a href="home">Home</a></nav></header>' }, footer: { html: "<footer><p>f</p></footer>" } };
    const out2 = parse(await site.build_site(p2.ctx, input as never));
    expect(p2.calls.find((c) => c.path.endsWith("/site/build"))!.body.spec).toMatchObject({ header: input.header, footer: input.footer });
    expect(out2.pages).toEqual([{ path: "index", title: "Home", preview: `/makes/site/${MAKE}/1/index.html`, sections: [{ key: "hero", name: "Hero" }] }, { path: "programs", title: "Programs", preview: `/makes/site/${MAKE}/1/programs.html`, sections: [{ key: "plans", name: "Plans" }, { key: null, name: "Loose" }] }]);
  });

  it("siteStart, rollback, races, placement, expectRev, caps, edit_site & rebuild_site_section", async () => {
    const doc = createCanvasDoc(), empty = sf(doc, 0);
    const cStart = siteCall(doc, empty, buildRoutes(empty), { context: { siteStart: { frameId: empty, makeId: null } } });
    expect(parse(await site.build_site(cStart.ctx, { title: "Drop", pages } as never))).toMatchObject({ frameId: empty, frameCreated: false });
    expect([listFrames(doc).length, getFrame(doc, empty)!.makeId, cStart.calls.find((c) => c.path === "/makes")!.body.frameId, cStart.calls.find((c) => c.path.endsWith("/site/build"))!.body.expectRev]).toEqual([1, MAKE, empty, 0]);

    const locked = sf(doc, 2000), built = sf(doc, 4000, { makeId: COPY }), layered = sf(doc, 6000), deleted = sf(doc, 8000);
    setLocked(doc, [locked], true, LOCAL); addText(doc, { frameId: layered, x: 10, y: 10, width: 200, height: 40, text: "Hi" }, LOCAL); remove(doc, [deleted], LOCAL);
    const before = listFrames(doc).length;
    for (const [frameId, why] of [[locked, /locked/], [built, /has a site now/], [layered, /has layers now/], [deleted, /is gone/]] as const) {
      const c = siteCall(doc, frameId, buildRoutes(), { context: { siteStart: { frameId, makeId: null } } });
      await expect(site.build_site(c.ctx, { title: "Drop", pages } as never)).rejects.toThrow(why);
      expect(c.calls).toEqual([]);
    }
    expect(listFrames(doc)).toHaveLength(before);

    const a = sf(doc, 10000), b = sf(doc, 12000);
    const wrong = makeTestCtx({ canvas: doc, selected: [a, b], context: { siteStart: { frameId: a, makeId: null } } });
    await expect(site.build_site(wrong.ctx, { frameId: b, title: "Drop", pages } as never)).rejects.toThrow(/this start is for frame/);
    expect(wrong.calls).toEqual([]);
    expect(parse(await site.build_site(siteCall(doc, a, buildRoutes()).ctx, { title: "Drop", pages } as never)).frameCreated).toBe(true);
    expect(getFrame(doc, a)!.makeId).toBeNull();

    const { doc: d3, frame: f3 } = makeSiteFrame();
    const draft = siteCall(d3, f3, { [`GET /makes/${MAKE}/site`]: () => [200, siteState({ rev: 0, frameId: f3 })], [`POST /makes/${MAKE}/site/build`]: () => [200, { state: siteState({ rev: 1, frameId: f3 }), version: siteVersion(1) }] }, { context: { siteStart: { frameId: f3, makeId: MAKE } } });
    expect(parse(await site.build_site(draft.ctx, { title: "Drop", pages } as never))).toMatchObject({ frameId: f3, frameCreated: false, makeId: MAKE });
    expect([draft.calls.some((c) => c.path === "/makes"), draft.calls.find((c) => c.path.endsWith("/site/build"))!.body.expectRev]).toEqual([false, 0]);
    const later = siteCall(d3, f3, { [`GET /makes/${MAKE}/site`]: () => [200, siteState({ rev: 1, frameId: f3 })] }, { context: { siteStart: { frameId: f3, makeId: MAKE } } });
    await expect(site.build_site(later.ctx, { title: "Drop", pages } as never)).rejects.toThrow(/has a site now/);
    expect(later.calls.some((c) => c.path.endsWith("/site/build"))).toBe(false);

    const dR = createCanvasDoc(), fR = sf(dR, 0), stStart = { context: { siteStart: { frameId: fR, makeId: null } } };
    // a run's cleanup never deletes a make: one this call made (201) is named as left behind, one it found is not named
    for (const [mSt, bSt, bBody, gRev, expRe] of [
      [200, 409, { error: "the site changed", rev: 1 }, null, /site changed/],
      [201, 409, { error: "the site changed", rev: 1 }, 1, /site changed/],
      [201, 422, { error: "bad html" }, 0, /bad html/],
    ] as const) {
      const c = siteCall(dR, fR, { "POST /makes": (x) => [mSt, { make: siteMake(x.body.frameId) }], [`POST /makes/${MAKE}/site/build`]: () => [bSt, bBody], ...(gRev !== null ? { [`GET /makes/${MAKE}/site`]: () => [200, siteState({ rev: gRev, frameId: fR })] } : {}) }, stStart);
      const err = await site.build_site(c.ctx, { title: "Drop", pages } as never).then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(expRe);
      expect(err?.message.endsWith(`Cleanup was not complete: make ${MAKE} was left behind with no frame linking it.`)).toBe(mSt === 201);
      expect(c.calls.some((x) => x.method === "DELETE")).toBe(false);
    }
    const other = "m_" + "f".repeat(32);
    const linkRace = siteCall(dR, fR, { "POST /makes": (x) => [201, { make: siteMake(x.body.frameId) }], [`POST /makes/${MAKE}/site/build`]: () => (setFrameMake(dR, fR, other, LOCAL), [200, { state: siteState({ rev: 1, frameId: fR }), version: siteVersion(1) }]) }, stStart);
    await expect(site.build_site(linkRace.ctx, { title: "Drop", pages } as never)).rejects.toThrow(/another site was linked/);
    expect(getFrame(dR, fR)!.makeId).toBe(other);

    const dVis = createCanvasDoc(), ad = createFrame(dVis, { makeType: "ad", presetId: "ad-square", x: 8000, y: 4000 }, LOCAL);
    const vis = makeTestCtx({ canvas: dVis, context: { visible: { x: 6000, y: 2000, width: 4000, height: 4000 } }, routes: buildRoutes() });
    const placed = getFrame(dVis, parse(await site.build_site(vis.ctx, { title: "Drop", pages } as never)).frameId)!, adObj = getFrame(dVis, ad)!;
    expect(Math.hypot(placed.left - 8000, placed.top - 4000)).toBeLessThan(3000);
    expect(Math.abs(placed.left - adObj.left) >= (placed.width + adObj.width) / 2 || Math.abs(placed.top - adObj.top) >= (placed.height + adObj.height) / 2).toBe(true);

    const dAuth = createCanvasDoc(), sFrame = sf(dAuth, 0), adFrame = createFrame(dAuth, { makeType: "ad", presetId: "ad-square", x: 3000, y: 0 }, LOCAL);
    await expect(site.build_site(makeTestCtx({ canvas: dAuth }).ctx, { frameId: sFrame, title: "x", pages } as never)).rejects.toThrow(/not selected/);
    await expect(site.build_site(siteCall(dAuth, adFrame).ctx, { frameId: adFrame, title: "x", pages } as never)).rejects.toThrow(/not a site frame/);
    expect(listFrames(dAuth)).toHaveLength(2);
    const d501 = createCanvasDoc();
    await expect(site.build_site(makeTestCtx({ canvas: d501, routes: { "POST /makes": () => [501, { error: "" }] } }).ctx, { title: "x", pages } as never)).rejects.toThrow(/not available yet/);
    expect(listFrames(d501)).toEqual([]);

    const { doc: dRev, frame: fRev } = makeSiteFrame();
    for (const [rev, next] of [[3, 4], [0, 1]] as const) {
      const r = siteCall(dRev, fRev, { [`GET /makes/${MAKE}/site`]: () => [200, siteState({ frameId: fRev, rev })], [`POST /makes/${MAKE}/site/build`]: () => [200, { state: siteState({ frameId: fRev, rev: next }), version: siteVersion(next) }] });
      await site.build_site(r.ctx, { title: "Gym", frameId: fRev, pages } as never);
      expect(r.calls.find((c) => c.path.endsWith("/site/build"))!.body.expectRev).toBe(rev);
    }
    await expect(site.build_site(siteCall(dRev, fRev, { [`GET /makes/${MAKE}/site`]: () => [200, siteState({ frameId: fRev, rev: 2 })], [`POST /makes/${MAKE}/site/build`]: () => [409, { error: "Use edit_site or rebuild_site_section to change the site.", rev: 2, code: "has_targeted_changes" }] }).ctx, { title: "Gym", frameId: fRev, pages } as never)).rejects.toThrow(/edit_site or rebuild_site_section/);
    const badF = siteCall(dRev, fRev, { [`GET /makes/${MAKE}/site`]: () => [200, siteState({ rev: 1, frameId: "elsewhere" })] });
    await expect(site.build_site(badF.ctx, { frameId: fRev, title: "x", pages } as never)).rejects.toThrow(/does not belong to frame/);
    expect(badF.calls.some((c) => c.path.endsWith("/site/build"))).toBe(false);

    const cap = siteCall(dRev, fRev, { [`GET /makes/${MAKE}/site`]: () => [200, siteState({ rev: 1, frameId: fRev })], [`POST /makes/${MAKE}/site/build`]: () => [200, { state: siteState({ rev: 2 }), version: siteVersion(2) }] });
    for (let i = 0; i < MAKER_RUN_CAPS.siteBuilds; i++) await site.build_site(cap.ctx, { frameId: fRev, title: "x", pages } as never);
    expect(cap.calls.some((c) => c.path === "/makes")).toBe(false);
    await expect(site.build_site(cap.ctx, { frameId: fRev, title: "x", pages } as never)).rejects.toThrow(/siteBuilds limit/);
    await expect(site.build_site(makeTestCtx({ canvas: null }).ctx, { title: "x", pages } as never)).rejects.toThrow(/canvas chat/);

    const edits = [{ op: "text", page: "index", stashId: "sa1", text: "New" }], secIn = { makeId: MAKE, rev: 1, key: "hero", html: "<section><h1>New</h1></section>", name: "Intro" };
    const eRoutes: Record<string, RouteFn> = {
      [`GET /makes/${MAKE}/site`]: () => [200, siteState({ rev: 1, frameId: fRev })],
      [`POST /makes/${MAKE}/site/edit`]: (c) => (c.body.rev === 1 ? [200, { state: siteState({ rev: 2 }), version: siteVersion(2) }] : [409, { error: "the site changed", rev: 2 }]),
      [`POST /makes/${MAKE}/site/section`]: (c) => (c.body.rev === 1 ? [200, { state: siteState({ rev: 2 }), version: siteVersion(2) }] : [409, { error: "the site changed", rev: 2 }]),
    };
    await expect(site.edit_site(makeTestCtx({ canvas: dRev, routes: eRoutes }).ctx, { makeId: MAKE, rev: 1, edits } as never)).rejects.toThrow(/not selected/);
    await expect(site.rebuild_site_section(makeTestCtx({ canvas: dRev, routes: eRoutes }).ctx, secIn as never)).rejects.toThrow(/not selected/);
    const ok = siteCall(dRev, fRev, eRoutes);
    expect(parse(await site.edit_site(ok.ctx, { makeId: MAKE, rev: 1, edits } as never))).toMatchObject({ rev: 2 });
    expect(ok.calls.at(-1)!.body).toEqual({ rev: 1, edits });
    await expect(site.edit_site(ok.ctx, { makeId: MAKE, rev: 5, edits } as never)).rejects.toThrow(/current rev 2/);
    expect(parse(await site.rebuild_site_section(ok.ctx, secIn as never))).toMatchObject({ rev: 2 });
    expect(ok.calls.at(-1)).toMatchObject({ path: `/makes/${MAKE}/site/section`, body: { rev: 1, key: "hero", html: secIn.html, name: "Intro" } });
    await expect(site.rebuild_site_section(ok.ctx, { ...secIn, rev: 4 } as never)).rejects.toThrow(/current rev 2/);
    await expect(site.edit_site(makeTestCtx({ routes: { [`GET /makes/${MAKE}/site`]: () => [200, siteState({ rev: 1, canvasId: "other" })] } }).ctx, { makeId: MAKE, rev: 1, edits } as never)).rejects.toThrow(/not on this canvas/);
    setLocked(dRev, [fRev], true, LOCAL);
    await expect(site.edit_site(siteCall(dRev, fRev, eRoutes).ctx, { makeId: MAKE, rev: 1, edits } as never)).rejects.toThrow(/locked/);
    await expect(site.edit_site(siteCall(createCanvasDoc(), fRev, eRoutes).ctx, { makeId: MAKE, rev: 1, edits } as never)).rejects.toThrow(/has no frame/);
  });
});

describe("get_selection site binding, page views and stale guards", () => {
  const hidden = (sel: any, makeId = MAKE) => {
    const f = sel.selectedFrames[0];
    expect([f.site, f.pageView, "makeId" in f, JSON.stringify(sel).includes(makeId)]).toEqual([undefined, undefined, false, false]);
  };

  it("shows verified site pages/sections, handles restores, withholds unverified bindings, and guards page views", async () => {
    const { doc, frame } = makeSiteFrame(), okSt = (over: object = {}) => ({ ...siteState({ frameId: frame, pages: TWO_PAGES, spec: SPEC }), ...over });
    expect(parse(await H.get_selection(siteCall(doc, frame, { [`GET /makes/${MAKE}/site`]: () => [200, okSt()] }).ctx, {})).selectedFrames[0]).toMatchObject({ makeId: MAKE, site: WANT });

    const select = async (st: object) => {
      const { doc: d, frame: f } = makeSiteFrame();
      return parse(await H.get_selection(siteCall(d, f, { [`GET /makes/${MAKE}/site`]: () => [200, { ...siteState({ frameId: f, pages: TWO_PAGES, spec: SPEC }), ...st, frameId: f }] }).ctx, {})).selectedFrames[0].site;
    };
    expect((await select({ spec: { ...SPEC, pages: [SPEC.pages[1], SPEC.pages[0]] } })).pages).toEqual(WANT.pages);
    const miss = await select({ spec: { ...SPEC, pages: [SPEC.pages[0]] } });
    expect([miss.pages[0].sections, miss.pages[1].sections]).toEqual([WANT.pages[0]!.sections, null]);
    expect((await select({ rev: 3, versions: [siteVersion(1, "build", TWO_PAGES), { ...siteVersion(2, "restore", TWO_PAGES), fromRev: 1, warnings: [SITE_SPEC_KEPT_WARNINGS[0]] }, siteVersion(3, "edit", TWO_PAGES)] })).pages.map((p: { sections: unknown }) => p.sections)).toEqual([null, null]);
    expect((await select({ rev: 2, versions: [siteVersion(1, "build", TWO_PAGES), { ...siteVersion(2, "restore", TWO_PAGES), fromRev: 1 }] })).pages).toEqual(WANT.pages);

    for (const [label, run] of [
      ["forged frame", () => { const { doc: d, frame: f } = makeSiteFrame(), real = sf(d, 3000); return siteCall(d, f, { [`GET /makes/${MAKE}/site`]: () => [200, okSt({ frameId: real })] }); }],
      ["other canvas", () => { const { doc: d, frame: f } = makeSiteFrame(); return siteCall(d, f, { [`GET /makes/${MAKE}/site`]: () => [200, okSt({ frameId: f, canvasId: "other" })] }); }],
      ["other make", () => { const { doc: d, frame: f } = makeSiteFrame(); return siteCall(d, f, { [`GET /makes/${MAKE}/site`]: () => [200, okSt({ frameId: f, makeId: COPY })] }); }],
      ["403 refusal", () => { const { doc: d, frame: f } = makeSiteFrame(); return siteCall(d, f, { [`GET /makes/${MAKE}/site`]: () => [403, { error: `make ${MAKE} belongs to someone else` }] }); }],
      ["rebound in flight", () => { const { doc: d, frame: f } = makeSiteFrame(); return siteCall(d, f, { [`GET /makes/${MAKE}/site`]: () => (setFrameMake(d, f, COPY, LOCAL), [200, okSt({ frameId: f })]) }); }],
      ["rebound during item fetch", () => { const { doc: d, frame: f } = makeSiteFrame(); return siteCall(d, f, { [`GET /makes/${MAKE}/site`]: () => [200, okSt({ frameId: f })], "GET /items/it_1": () => (setFrameMake(d, f, COPY, LOCAL), [404, { error: "gone" }]) }, { itemIds: ["it_1"] }); }],
      ["locked", () => { const { doc: d, frame: f } = makeSiteFrame(); setLocked(d, [f], true, LOCAL); return siteCall(d, f, { [`GET /makes/${MAKE}/site`]: () => [200, okSt({ frameId: f })] }); }],
      ["mismatched own id", () => { const { doc: d, frame: f } = makeSiteFrame(); (root(d, "artboards").get(f) as Y.Map<unknown>).set("id", "frame-elsewhere"); return siteCall(d, f, { [`GET /makes/${MAKE}/site`]: () => [200, okSt({ frameId: f })] }); }],
      ["google mode", () => { const { doc: d, frame: f } = makeSiteFrame(); return siteCall(d, f, { [`GET /makes/${MAKE}/site`]: () => [200, okSt({ frameId: f })] }, { mode: "google" }); }],
      ["malformed makeId", () => { const { doc: d, frame: f } = makeSiteFrame(createCanvasDoc(), "../../items/x?y=1"); return siteCall(d, f); }],
    ] as const) {
      const { ctx, calls } = run(), out = parse(await H.get_selection(ctx, {}));
      hidden(out, label === "malformed makeId" ? "../../items/x?y=1" : MAKE);
      expect(JSON.stringify(out), label).not.toMatch(/Programs|someone else/);
      if (["locked", "mismatched own id", "google mode", "malformed makeId"].includes(label)) expect(calls.filter((c) => c.path.includes("/site")), label).toEqual([]);
    }

    const dAd = createCanvasDoc(), ad = createFrame(dAd, { makeType: "ad", presetId: "ad-square", name: "Ad", x: 0, y: 0 }, LOCAL);
    setFrameMake(dAd, ad, MAKE, LOCAL);
    expect(parse(await H.get_selection(siteCall(dAd, ad).ctx, {})).selectedFrames[0].makeId).toBe(MAKE);

    const withViews = (by: "local-user" | "agent:chat" = LOCAL) => {
      const { doc: d, frame: owner } = makeSiteFrame(createCanvasDoc(), MAKE, "Gym", by);
      const [programs, contact] = showSitePages(d, owner, THREE_PAGES, LOCAL);
      return { doc: d, owner, programs: programs!, contact: contact! };
    };
    const v = withViews(), decoy = sf(v.doc, 0, { y: 4000, name: "Decoy", makeId: MAKE });
    for (const run of [() => site.build_site(siteCall(v.doc, v.programs).ctx, { title: "Gym", frameId: v.programs, pages } as never), () => H.export_frame(siteCall(v.doc, v.programs).ctx, { frameId: v.programs, format: "png" }), () => H.save_make(siteCall(v.doc, v.programs).ctx, { frameId: v.programs })]) {
      const msg = await run().then(() => "ok", (e: Error) => e.message);
      expect(msg).toMatch(/page view.*site's own frame/);
      expect(msg).not.toContain(decoy);
      expect(msg).not.toContain("Decoy");
    }

    const edits = [{ op: "text", page: "programs", stashId: "sa1", text: "New" }];
    const wRoutes = (fid: string): Record<string, RouteFn> => ({ [`GET /makes/${MAKE}/site`]: () => [200, siteState({ frameId: fid, pages: THREE_PAGES })], [`POST /makes/${MAKE}/site/edit`]: () => [200, { state: siteState({ frameId: fid, pages: THREE_PAGES }), version: siteVersion(2, "edit", THREE_PAGES) }], [`POST /makes/${MAKE}/site/section`]: () => [200, { state: siteState({ frameId: fid, pages: THREE_PAGES }), version: siteVersion(2, "edit", THREE_PAGES) }] });
    const fCtx = siteCall(v.doc, v.programs, wRoutes(v.owner));
    await expect(site.edit_site(fCtx.ctx, { makeId: MAKE, rev: 1, edits } as never)).rejects.toThrow(new RegExp(`not selected.*${v.owner}`));
    await expect(site.rebuild_site_section(fCtx.ctx, { makeId: MAKE, rev: 1, key: "hero", html: "<section><h1>x</h1></section>" } as never)).rejects.toThrow(new RegExp(v.owner));
    expect(fCtx.calls.filter((c) => c.method === "POST")).toEqual([]);

    const own = withViews(AGENT), oCtx = siteCall(own.doc, own.programs, wRoutes(own.owner));
    expect(parse(await site.edit_site(oCtx.ctx, { makeId: MAKE, rev: 1, edits } as never))).toMatchObject({ rev: 2 });
    setLocked(own.doc, [own.owner], true, LOCAL);
    await expect(site.edit_site(oCtx.ctx, { makeId: MAKE, rev: 1, edits } as never)).rejects.toThrow(/locked/);
    await expect(site.edit_site(siteCall(own.doc, own.programs, wRoutes(own.programs)).ctx, { makeId: MAKE, rev: 1, edits } as never)).rejects.toThrow(/has no frame/);

    const okSel = parse(await H.get_selection(siteCall(v.doc, v.programs, wRoutes(v.owner)).ctx, {}));
    expect(okSel.selectedFrames[0]).toMatchObject({ makeId: MAKE, pageView: { path: "programs", ownerFrameId: v.owner } });
    expect(okSel.selectedFrames[0].site).toBeUndefined();

    const oddPages = THREE_PAGES.map((p) => (p.path === "programs" ? { ...p, file: "programs-old.html" } : p));
    for (const [selId, st, mode] of [
      [v.contact, siteState({ frameId: v.owner, pages: THREE_PAGES.slice(0, 2) }), undefined],
      [v.programs, siteState({ frameId: "gone", pages: THREE_PAGES }), undefined],
      [v.programs, siteState({ frameId: v.owner, canvasId: "other", pages: THREE_PAGES }), undefined],
      [v.programs, siteState({ frameId: v.owner, makeId: COPY, pages: THREE_PAGES }), undefined],
      [v.programs, siteState({ frameId: v.owner, pages: THREE_PAGES }), "google" as const],
      [v.programs, siteState({ frameId: v.owner, pages: oddPages }), undefined],
      [v.programs, siteState({ frameId: v.owner, rev: 0, pages: THREE_PAGES }), undefined],
    ] as const) {
      const c = siteCall(v.doc, selId, { [`GET /makes/${MAKE}/site`]: () => [200, st] }, { mode });
      hidden(parse(await H.get_selection(c.ctx, {})));
      if (mode === "google") expect(c.calls.filter((x) => x.path.includes("/site"))).toEqual([]);
    }

    const becomeView = (d: Doc, id: string) => (d.getMap("artboards").get(id) as Y.Map<unknown>).set("sitePage", "programs");
    const s1 = withViews(AGENT), e1 = siteCall(s1.doc, s1.owner, { [`GET /makes/${MAKE}`]: () => [200, { make: siteMake(s1.owner, MAKE, 1) }] }, { flush: async () => void becomeView(s1.doc, s1.owner) });
    await expect(H.export_frame(e1.ctx, { frameId: s1.owner, format: "png" })).rejects.toThrow(/page view/);
    expect(e1.calls.filter((c) => c.method !== "GET")).toEqual([]);
    const s2 = withViews(AGENT), e2 = siteCall(s2.doc, s2.owner, { [`GET /makes/${MAKE}`]: () => (becomeView(s2.doc, s2.owner), [200, { make: siteMake(s2.owner, MAKE, 1) }]) });
    await expect(H.save_make(e2.ctx, { frameId: s2.owner })).rejects.toThrow(/page view/);
    expect(e2.calls.filter((c) => c.method !== "GET")).toEqual([]);
    const d4 = createCanvasDoc(), f4 = sf(d4, 0);
    const e3 = siteCall(d4, f4, { "POST /makes": () => (becomeView(d4, f4), [201, { make: siteMake(f4) }]), [`GET /makes/${MAKE}/site`]: () => [200, siteState({ frameId: f4, rev: 0 })] });
    await expect(site.build_site(e3.ctx, { title: "Gym", frameId: f4, pages } as never)).rejects.toThrow(new RegExp(`page view[\\s\\S]*make ${MAKE} was left behind with no frame linking it\\.$`));
    expect(e3.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`)).toEqual(["POST /makes"]);
    const d5 = createCanvasDoc(), f5 = sf(d5, 0);
    const e4 = siteCall(d5, f5, { "POST /makes": () => [201, { make: siteMake(f5) }], [`POST /makes/${MAKE}/site/build`]: () => (becomeView(d5, f5), [200, { state: siteState({ frameId: f5 }), version: siteVersion(1) }]) });
    await expect(site.build_site(e4.ctx, { title: "Gym", frameId: f5, pages } as never)).rejects.toThrow(/page view/);
    expect((d5.getMap("artboards").get(f5) as Y.Map<unknown>).get("makeId")).not.toBe(MAKE);
    const s5 = withViews(AGENT);
    hidden(parse(await H.get_selection(siteCall(s5.doc, s5.owner, { [`GET /makes/${MAKE}/site`]: () => (becomeView(s5.doc, s5.owner), [200, siteState({ frameId: s5.owner, pages: THREE_PAGES })]) }).ctx, {})));
  });
});

describe("duplicate_site", () => {
  const COPY_FRAME = uuidv7();
  const dupRoutes = (frame: string, rev = 3): Record<string, RouteFn> => ({ [`GET /makes/${MAKE}/site`]: () => [200, siteState({ rev, frameId: frame })], [`POST /makes/${MAKE}/site/duplicate`]: () => [201, { state: siteState({ rev: 1, frameId: COPY_FRAME, makeId: COPY }), version: siteVersion(1), sourceRev: rev }] });
  const dupSite = (rev = 3) => { const s = makeSiteFrame(createCanvasDoc(), MAKE, "Studio home"); return { ...s, routes: dupRoutes(s.frame, rev) }; };
  const overlaps = (a: FrameNode, b: FrameNode) => a.left - a.width / 2 < b.left + b.width / 2 && b.left - b.width / 2 < a.left + a.width / 2 && a.top - a.height / 2 < b.top + b.height / 2 && b.top - b.height / 2 < a.top + a.height / 2;
  const snap = (doc: Doc, id: string) => JSON.parse(JSON.stringify(getFrame(doc, id)));

  it("lets the run review the copy it made, not the source, with its site views", async () => {
    const { doc, frame, routes } = dupSite(), { ctx } = siteCall(doc, frame, routes);
    const out = parse(await site.duplicate_site(ctx, { frameId: frame }));
    expect(out).toMatchObject({ viewsLeft: expect.any(Number), siteViewsLeft: SITE_REVIEW_VIEWS });
    expect([out.frameId, frame].map((id: string) => builtHere(ctx, id))).toEqual([true, false]);
  });

  it("copies beside source undoably, handles titles/blockers, refusals, faults, caps and tool registration", async () => {
    const { doc, frame, routes } = dupSite(), before = snap(doc, frame), undo = createUndoManager(doc, AGENT);
    let txs = 0;
    doc.on("afterTransaction", (t) => void (t.origin === AGENT && t.changed.size > 0 && txs++));
    const { ctx, calls } = siteCall(doc, frame, routes);
    const out = parse(await site.duplicate_site(ctx, { frameId: frame }));
    expect(calls.find((c) => c.method === "POST")).toMatchObject({ path: `/makes/${MAKE}/site/duplicate`, body: {} });
    expect(out).toMatchObject({ frameId: COPY_FRAME, makeId: COPY, rev: 1, sourceFrameId: frame, sourceMakeId: MAKE, sourceRev: 3 });
    const src = getFrame(doc, frame)!, copy = getFrame(doc, out.frameId)!;
    expect(copy).toMatchObject({ makeType: "site", presetId: src.presetId, width: src.width, height: src.height, makeId: COPY, name: "Studio home copy", createdBy: AGENT, parentId: null });
    expect([copy.top === src.top, copy.left > src.left, overlaps(src, copy), txs]).toEqual([true, true, false, 1]);
    expect(snap(doc, frame)).toEqual(before);
    undo.undo();
    expect([listFrames(doc).map((f) => f.id), undo.canUndo()]).toEqual([[frame], false]);

    const titled = dupSite(), tCtx = siteCall(titled.doc, titled.frame, { ...titled.routes, [`PATCH /makes/${COPY}`]: () => [200, { make: { title: "Variant" } }] });
    expect(getFrame(titled.doc, parse(await site.duplicate_site(tCtx.ctx, { frameId: titled.frame, title: "Variant" })).frameId)?.name).toBe("Variant");
    expect(tCtx.calls.find((c) => c.method === "PATCH")?.body).toEqual({ title: "Variant" });
    const failName = dupSite(), fnCtx = siteCall(failName.doc, failName.frame, failName.routes);
    // a run's cleanup never deletes a make: the copy is left behind, named, and only the frame it did not place is refunded
    await expect(site.duplicate_site(fnCtx.ctx, { frameId: failName.frame, title: "Variant" })).rejects.toThrow(`The copy could not be named. Cleanup was not complete: site make ${COPY} was copied and left behind with no frame linking it.`);
    expect([fnCtx.calls.at(-1)?.method, fnCtx.calls.filter((c) => c.method === "DELETE"), fnCtx.ctx.budget.maker]).toEqual(["PATCH", [], expect.objectContaining({ siteBuilds: 1, nodes: 0 })]);

    const blk = dupSite(), bSrc = getFrame(blk.doc, blk.frame)!, blocker = sf(blk.doc, bSrc.left + bSrc.width + 80, { y: bSrc.top });
    const bOut = parse(await site.duplicate_site(siteCall(blk.doc, blk.frame, blk.routes).ctx, { frameId: blk.frame }));
    for (const o of [blk.frame, blocker]) expect(overlaps(getFrame(blk.doc, o)!, getFrame(blk.doc, bOut.frameId)!)).toBe(false);

    for (const [name, setup, msg, rev] of [
      ["missing", () => ({ id: "nope", selected: ["nope"] }), /not on this canvas/],
      ["not a site", (d: Doc) => { const id = createFrame(d, { makeType: "ad", presetId: "ad-square", x: 5000, y: 0 }, LOCAL); return { id, selected: [id] }; }, /not a site frame/],
      ["locked", (d: Doc, f: string) => (setLocked(d, [f], true, LOCAL), { id: f, selected: [f] }), /locked/],
      ["page view", (d: Doc, f: string) => { const [pv] = showSitePages(d, f, [{ path: "about", title: "About" }], LOCAL); return { id: pv!, selected: [pv!] }; }, /page view|own frame/i],
      ["foreign", (_d: Doc, f: string) => ({ id: f, selected: [] }), /select|made/],
      ["no make", (d: Doc) => { const id = sf(d, 5000); return { id, selected: [id] }; }, /no site yet/],
      ["not built", (_d: Doc, f: string) => ({ id: f, selected: [f] }), /no built version/, 0],
    ] as [string, (d: Doc, f: string) => { id: string; selected: string[] }, RegExp, number?][]) {
      const s = dupSite(rev ?? 3), { id, selected } = setup(s.doc, s.frame), n0 = listFrames(s.doc).length;
      const c = makeTestCtx({ canvas: s.doc, selected, routes: s.routes });
      await expect(site.duplicate_site(c.ctx, { frameId: id }), name).rejects.toThrow(msg);
      expect([c.calls.filter((x) => x.method !== "GET"), listFrames(s.doc).length], name).toEqual([[], n0]);
    }
    for (const opts of [{ scope: { type: "library" as const } }, { mode: "google" as const }]) {
      const s = dupSite(), c = siteCall(s.doc, s.frame, s.routes, opts);
      await expect(site.duplicate_site(c.ctx, { frameId: s.frame })).rejects.toThrow();
      expect(c.calls).toEqual([]);
    }

    const sLock = dupSite(), lCtx = siteCall(sLock.doc, sLock.frame, sLock.routes, { during: (c) => void (c.method === "POST" && setLocked(sLock.doc, [sLock.frame], true, LOCAL)) });
    await expect(site.duplicate_site(lCtx.ctx, { frameId: sLock.frame })).rejects.toThrow(`frame ${sLock.frame} changed while its site was copied. Cleanup was not complete: site make ${COPY} was copied and left behind with no frame linking it.`);
    expect([lCtx.calls.filter((c) => c.method === "DELETE"), listFrames(sLock.doc).map((f) => f.id)]).toEqual([[], [sLock.frame]]);

    for (const bad of [siteState({ rev: 1, frameId: COPY_FRAME, makeId: MAKE }), siteState({ rev: 1, frameId: COPY_FRAME, makeId: COPY, canvasId: "other" })]) {
      const s = dupSite(); s.routes[`POST /makes/${MAKE}/site/duplicate`] = () => [201, { state: bad, version: siteVersion(1), sourceRev: 3 }];
      const c = siteCall(s.doc, s.frame, s.routes), err = await site.duplicate_site(c.ctx, { frameId: s.frame }).then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(/uncertain/);
      expect(err?.message).not.toMatch(/Nothing was copied/);
      expect([c.calls.filter((x) => x.method === "DELETE"), c.ctx.budget.maker?.siteBuilds]).toEqual([[], 1]);
    }
    {
      const s = dupSite(), c = siteCall(s.doc, s.frame, s.routes, { during: (x) => void (x.method === "POST" && setLocked(s.doc, [s.frame], true, LOCAL)) });
      const err = await site.duplicate_site(c.ctx, { frameId: s.frame }).then(() => null, (e: Error) => e);
      expect(err?.message).toContain(COPY);
      expect(err?.message).not.toMatch(/Nothing was copied/);
      expect(c.ctx.budget.maker).toMatchObject({ siteBuilds: 1, nodes: 0 });
    }
    const sFlush = dupSite(), fCtx = siteCall(sFlush.doc, sFlush.frame, sFlush.routes, { flush: () => Promise.reject(new Error("timeout")) });
    const fErr = await site.duplicate_site(fCtx.ctx, { frameId: sFlush.frame }).then(() => null, (e: Error) => e);
    expect([fErr?.message.includes(COPY), fErr?.message.includes(COPY_FRAME), fCtx.calls.filter((x) => x.method === "DELETE")]).toEqual([true, true, []]);

    const sClash = dupSite(), clash = createFrame(sClash.doc, { id: COPY_FRAME, makeType: "ad", presetId: "ad-square", x: 9000, y: 0 }, LOCAL);
    const clCtx = siteCall(sClash.doc, sClash.frame, sClash.routes);
    await expect(site.duplicate_site(clCtx.ctx, { frameId: sClash.frame })).rejects.toThrow(`the copy could not be placed on the canvas. Cleanup was not complete: site make ${COPY} was copied and left behind with no frame linking it.`);
    expect([getFrame(sClash.doc, clash)?.makeType, clCtx.ctx.budget.maker?.siteBuilds ?? 0, clCtx.calls.filter((c) => c.method === "DELETE")]).toEqual(["ad", 1, []]);

    const sRef = dupSite(); sRef.routes[`POST /makes/${MAKE}/site/duplicate`] = () => [409, { error: "the site has not been built yet" }];
    const rCtx = siteCall(sRef.doc, sRef.frame, sRef.routes);
    await expect(site.duplicate_site(rCtx.ctx, { frameId: sRef.frame })).rejects.toThrow(/not been built/);
    expect(rCtx.ctx.budget.maker).toMatchObject({ siteBuilds: 0, nodes: 0 });

    const sCap = dupSite(), capCtx = siteCall(sCap.doc, sCap.frame, sCap.routes);
    capCtx.ctx.budget.maker = { siteBuilds: MAKER_RUN_CAPS.siteBuilds };
    await expect(site.duplicate_site(capCtx.ctx, { frameId: sCap.frame })).rejects.toThrow();

    expect([CANVAS_WRITE_TOOLS.includes("duplicate_site"), AGENT_ACTIVE_TOOL_NAMES.includes("duplicate_site"), descriptions.duplicate_site.length <= 400]).toEqual([true, true, true]);
    const openCfg = makeTestCtx({ tools: AGENT_ACTIVE_TOOL_NAMES, mode: "open" }).ctx.config;
    expect([registeredTools(openCfg).includes("duplicate_site"), registeredTools({ ...openCfg, mode: "google" }).includes("duplicate_site")]).toEqual([true, false]);
    const sc = SITE_MAKER_TOOL_INPUTS.duplicate_site;
    expect([sc.safeParse({ frameId: "f" }).success, sc.safeParse({ frameId: "f", name: "x" }).success, sc.safeParse({}).success]).toEqual([true, false, false]);
  });
});

// A frame build_site works on can be relinked to another site while the call waits on the web API: the call checks the
// frame's link on the canvas as the sync server holds it right before it asks for the build, and builds nothing then.
describe("build_site and a frame relinked while it waits", () => {
  const OTHER = "m_" + "c".repeat(32);
  const changed = (frame: string) => `frame ${frame} links make ${OTHER} now: it changed while this call waited, so this call stopped and left the frame as it is`;
  const built = (frame: string): RouteFn => () => [200, { state: siteState({ rev: 3, frameId: frame }), version: siteVersion(3) }];
  it("builds nothing on a frame whose site a person replaces with another while the call reads its site", async () => {
    const { doc, frame } = makeSiteFrame(createCanvasDoc(), MAKE, "Drop", AGENT);
    const c = siteCall(doc, frame, {
      [`GET /makes/${MAKE}/site`]: () => (setFrameMake(doc, frame, OTHER, LOCAL), [200, siteState({ rev: 2, frameId: frame })]),
      [`POST /makes/${MAKE}/site/build`]: built(frame),
    });
    const err = await site.build_site(c.ctx, { frameId: frame, title: "Drop", pages } as never).then(() => null, (e: Error) => e);
    expect(err?.message).toBe(changed(frame));
    expect(c.calls.filter((x) => x.method !== "GET")).toEqual([]);
    expect([getFrame(doc, frame)?.makeId, c.ctx.budget.maker?.siteBuilds ?? 0]).toEqual([OTHER, 0]);
  });
  it("builds nothing on a frame with no site that a person links to another site while the call makes one, and leaves its own make behind", async () => {
    const { doc, frame } = makeSiteFrame(createCanvasDoc(), null, "Drop", AGENT);
    const c = siteCall(doc, frame, {
      "POST /makes": () => (setFrameMake(doc, frame, OTHER, LOCAL), [201, { make: siteMake(frame) }]),
      [`POST /makes/${MAKE}/site/build`]: built(frame),
    });
    const err = await site.build_site(c.ctx, { frameId: frame, title: "Drop", pages } as never).then(() => null, (e: Error) => e);
    expect(err?.message).toBe(`${changed(frame)}. Cleanup was not complete: make ${MAKE} was left behind with no frame linking it.`);
    expect(c.calls.filter((x) => x.method !== "GET").map((x) => `${x.method} ${x.path}`)).toEqual(["POST /makes"]);
    expect([getFrame(doc, frame)?.makeId, c.ctx.budget.maker?.siteBuilds ?? 0]).toEqual([OTHER, 0]);
  });
});

// The #4 review of 8b00c76: a build whose answer is lost may have run. The error names the make, the frame, what the
// frame links now and that the build's outcome is unknown, so the next step reads the site before it builds again.
describe("build_site whose build answer is lost", () => {
  const OTHER = "m_" + "c".repeat(32), lost = () => { throw new Error("connection reset"); };
  const unknown = (frame: string, state: string, read = "") => `the build of make ${MAKE} at rev 0 got no answer (the Stash House web API is not reachable), so whether the site was built is unknown; ${state}. Read the site${read} before building again: a rev above 0 means a build ran`;
  it.each([
    ["links the frame to the make, as for a build that ran", (_d: Doc, _f: string) => {}, (f: string) => [`frame ${f} links make ${MAKE}`, ` (read_site on frame ${f})`], MAKE],
    ["keeps another make a person linked meanwhile", (d: Doc, f: string) => setFrameMake(d, f, OTHER, LOCAL), (f: string) => [`frame ${f} links make ${OTHER} now, which it keeps, so it does not link make ${MAKE}`, ""], OTHER],
    ["says the frame is gone when a person removed it", (d: Doc, f: string) => remove(d, [f], LOCAL), (f: string) => [`frame ${f} is gone from the canvas, so it does not link make ${MAKE}`, ""], undefined],
  ] as const)("%s", async (_name, meanwhile, says, links) => {
    const { doc, frame } = makeSiteFrame(createCanvasDoc(), null, "Drop", AGENT);
    const c = siteCall(doc, frame, { "POST /makes": () => [201, { make: siteMake(frame) }], [`POST /makes/${MAKE}/site/build`]: () => { meanwhile(doc, frame); return lost(); } });
    const err = await site.build_site(c.ctx, { frameId: frame, title: "Drop", pages } as never).then(() => null, (e: Error) => e);
    const [state, read] = says(frame);
    expect(err?.message).toBe(unknown(frame, state!, read));
    expect(getFrame(doc, frame)?.makeId).toBe(links);
  });
});
