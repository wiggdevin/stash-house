import { createCanvasDoc, createFrame, getFrame, listFrames, LOCAL, setFrameMake, setLocked, showSitePages } from "@stash/doc";
import { MAKER_RUN_CAPS } from "@stash/schema";
import { describe, expect, it } from "vitest";
import type { Doc } from "yjs";
import { appProblems } from "../src/maker/app-check";
import { builtHere, handlers as site } from "../src/maker/site";
import { MAX_VIEW_CALLS, TOOL_HANDLERS as H } from "../src/tools";
import { MAKE_D as MAKE, makeTestCtx, parseUntrusted as parse, siteMake, siteState, siteVersion, type RouteFn } from "./helpers";

const screens = [["index", "Home"], ["camera", "Camera"], ["cards", "Cards"]].map(([path, title]) => ({ path: path!, title: title!, file: `${path}.html` }));
const pages = screens.map(({ path, title }) => ({ path, title, sections: [{ html: "<div>x</div>" }] }));
const phone = { width: 390, height: 844, device: "iphone", makeType: "site", makeId: MAKE };
const routes = (frameId?: string, shown = screens): Record<string, RouteFn> => ({
  "POST /makes": (c) => [201, { make: siteMake(c.body.frameId) }],
  [`GET /makes/${MAKE}/site`]: () => [200, siteState({ frameId: frameId ?? "f", pages: shown })],
  [`POST /makes/${MAKE}/site/build`]: () => [200, { state: siteState({ frameId: frameId ?? "f", pages: shown }), version: siteVersion(1, "build", shown) }],
  [`POST /makes/${MAKE}/site/edit`]: () => [200, { state: siteState({ frameId: frameId ?? "f", pages: shown }), version: siteVersion(2, "edit", shown) }],
});
const build = async (doc: Doc, input: object, extra: Parameters<typeof makeTestCtx>[0] = {}) => {
  const c = makeTestCtx({ canvas: doc, routes: routes(), ...extra });
  return { ...c, out: parse(await site.build_site(c.ctx, { title: "Trails", pages, ...input } as never)) };
};
const app = (by: string = LOCAL, presetId = "site-iphone") => {
  const doc = createCanvasDoc(), owner = createFrame(doc, { makeType: "site", presetId, x: 0, y: 0 }, by as never);
  setFrameMake(doc, owner, MAKE, by as never);
  const [camera, cards] = showSitePages(doc, owner, screens, by as never);
  return { doc, owner, camera: camera!, cards: cards! };
};

describe("building a phone app", () => {
  it("shows every screen on the canvas as an iPhone, home first, without overlap", async () => {
    const doc = createCanvasDoc(), { out, ctx } = await build(doc, { app: true });
    expect(out.screenFrameIds).toHaveLength(3);
    expect(out.screenFrameIds[0]).toBe(out.frameId);
    const frames = out.screenFrameIds.map((id: string) => getFrame(doc, id)!);
    for (const f of frames) expect(f).toMatchObject(phone);
    expect(frames.map((f: { sitePage?: string }) => f.sitePage ?? null)).toEqual([null, "camera", "cards"]);
    expect(frames[1].left - frames[0].left).toBeGreaterThan(390);
    expect(frames[2].left - frames[1].left).toBeGreaterThan(390);
    expect(ctx.budget.maker?.nodes).toBe(3);
  });

  it("counts the app and its screens as built here, and nothing else", async () => {
    const doc = createCanvasDoc(), other = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 9000, y: 0, name: "Ad" }, LOCAL), { out, ctx } = await build(doc, { app: true });
    expect([...out.screenFrameIds, other].map((id: string) => builtHere(ctx, id))).toEqual([true, true, true, false]);
    expect(builtHere({ ...ctx, budget: { generations: 0, removals: 0 } }, out.frameId)).toBe(false);
  });

  it("does not spend a site view on a desktop site's page view, which the server never counts as built here", async () => {
    const doc = createCanvasDoc(), { out, ctx } = await build(doc, {});
    const [page] = showSitePages(doc, out.frameId, screens, LOCAL);
    ctx.budget.views = MAX_VIEW_CALLS;
    expect([out.frameId, page!].map((id: string) => builtHere(ctx, id))).toEqual([true, false]);
    await expect(H.view_frame(ctx, { frameIds: [page!] })).rejects.toThrow(/only the sites and app screens it built/);
    expect(ctx.budget.siteViews ?? 0).toBe(0);
  });

  it("leaves an ordinary site as it was: one desktop frame", async () => {
    const doc = createCanvasDoc(), { out } = await build(doc, {});
    expect(out.screenFrameIds).toBeUndefined();
    expect(listFrames(doc)).toHaveLength(1);
    expect(getFrame(doc, out.frameId)).toMatchObject({ width: 1440, presetId: "site-desktop" });
    expect(getFrame(doc, out.frameId)!.device).toBeUndefined();
  });

  it("turns the empty site frame a chat started from into the phone", async () => {
    const doc = createCanvasDoc(), id = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
    const { out } = await build(doc, { app: true }, { selected: [id], routes: routes(id), context: { siteStart: { frameId: id, makeId: null } } });
    expect(out.frameId).toBe(id);
    expect(getFrame(doc, id)).toMatchObject(phone);
    expect(out.screenFrameIds).toHaveLength(3);
  });

  it("adds only new screens when it builds again, app flag or not", async () => {
    const { doc, owner, camera, cards } = app();
    const more = [...screens, { path: "profile", title: "Profile", file: "profile.html" }];
    const { out } = await build(doc, { frameId: owner, pages: more.map(({ path, title }) => ({ path, title, sections: pages[0]!.sections })) }, { selected: [owner], routes: routes(owner, more) });
    expect(out.screenFrameIds.slice(0, 3)).toEqual([owner, camera, cards]);
    expect(listFrames(doc)).toHaveLength(4);
  });

  it("never deletes the frame of a screen that went away, whoever made it, and names it", async () => {
    for (const [by, extra] of [["agent:chat", {}], [LOCAL, {}], [LOCAL, { ownerAutonomy: true }]] as const) {
      const a = app(by), { out, ctx } = await build(a.doc, { frameId: a.owner, app: true, pages: pages.slice(0, 1) }, { selected: [a.owner], routes: routes(a.owner, screens.slice(0, 1)), ...extra });
      expect([out.screenFrameIds, out.leftScreens.length, listFrames(a.doc).length, ctx.budget.removals]).toEqual([[a.owner], 2, 3, 0]);
      expect(out.leftScreens.join()).toContain(`frame ${a.cards} shows screen "cards", which this build does not have`);
    }
  });

  it("gives the iPhone look only to screens it may edit", async () => {
    const a = app(LOCAL, "site-desktop"), before = getFrame(a.doc, a.cards)!;
    const { out } = await build(a.doc, { frameId: a.owner, app: true }, { selected: [a.owner, a.camera], routes: routes(a.owner) });
    expect([getFrame(a.doc, a.owner), getFrame(a.doc, a.camera)]).toMatchObject([phone, phone]);
    expect(getFrame(a.doc, a.cards)).toEqual(before);
    expect(out.screenFrameIds).toEqual([a.owner, a.camera]);
    expect(out.leftScreens).toEqual([expect.stringContaining(`frame ${a.cards} shows screen "cards" without the iPhone look`)]);
  });

  it("keeps the build and warns when the other screens cannot be shown", async () => {
    const doc = createCanvasDoc(), c = makeTestCtx({ canvas: doc, routes: routes() });
    c.ctx.budget.maker = { nodes: MAKER_RUN_CAPS.nodes - 1 };
    const out = parse(await site.build_site(c.ctx, { title: "Trails", pages, app: true } as never));
    expect(out).toMatchObject({ rev: 1, makeId: MAKE });
    expect(out.warnings.join()).toMatch(/app is built, but not every screen shows on the canvas/);
  });
});

describe("changing a phone app from any of its screens", () => {
  const edit = { makeId: MAKE, rev: 1, edits: [{ op: "text", page: "camera", stashId: "sa1", text: "New" }] } as never;

  it("takes a selected screen as selecting the app", async () => {
    const { doc, owner, camera } = app();
    const c = makeTestCtx({ canvas: doc, selected: [camera], routes: routes(owner) });
    expect(parse(await site.edit_site(c.ctx, edit))).toMatchObject({ rev: 2 });
  });

  it("still refuses with nothing of the app selected, a locked app, an ordinary site's page view, and Google mode", async () => {
    const a = app(), other = createFrame(a.doc, { makeType: "ad", presetId: "ad-square", x: 9000, y: 0 }, LOCAL);
    await expect(site.edit_site(makeTestCtx({ canvas: a.doc, selected: [other], routes: routes(a.owner) }).ctx, edit)).rejects.toThrow(/not selected/);
    await expect(site.edit_site(makeTestCtx({ canvas: a.doc, selected: [a.camera], routes: routes(a.owner), mode: "google" }).ctx, edit)).rejects.toThrow();
    setLocked(a.doc, [a.owner], true, LOCAL);
    await expect(site.edit_site(makeTestCtx({ canvas: a.doc, selected: [a.camera], routes: routes(a.owner) }).ctx, edit)).rejects.toThrow(/locked/);
    const s = app(LOCAL, "site-phone");
    await expect(site.edit_site(makeTestCtx({ canvas: s.doc, selected: [s.camera], routes: routes(s.owner) }).ctx, edit)).rejects.toThrow(/not selected/);
  });
});

describe("checking that screens look like an iPhone app", () => {
  const good = `<div class="relative h-[844px] w-full bg-p1"><button><i class="ios-icon text-[22px]">chevron_left</i></button><h1 class="text-[34px] -translate-x-1/2">Cards</h1><i class="ios-icon text-[64px]">play_fill</i></div>`;
  const one = (html: string, path = "cards") => appProblems([{ path, html }]).join("\n");

  it("passes plain iPhone screens, large icons included", () => {
    expect(appProblems([{ path: "cards", html: good }])).toEqual([]);
    expect(one(good.replace("chevron_left", "gift"), "index")).toBe("");
  });

  it("names the screen and what is wrong", () => {
    for (const c of ["-skew-y-6", "skew-x-[8deg]", "rotate-y-12", "perspective-near", "-scale-x-100", "scale-y-150", "[transform:perspective(600px)_rotateY(20deg)]"])
      expect(one(good.replace("text-[34px]", `text-[34px] ${c}`)), c).toMatch(/screen "cards": slanted/);
    expect(one(good.replace("text-[34px]", "text-[96px]"))).toMatch(/type at 96px reads as a poster/);
    expect(one(good.replace("text-[34px]", "text-7xl"))).toMatch(/type at 72px/);
    expect(one(good.replace("text-[34px]", "text-[8px]"))).toMatch(/8px is too small/);
    expect(one(good.replace("h-[844px]", "h-full"))).toMatch(/not 844px high/);
    expect(one("<div class='h-[844px]'>Hi</div>")).toMatch(/no icons[\s\S]*no way back/);
    // a film that follows the thumb is taller than the phone, so its screen is not held to one phone's height
    const scene = good.replace('<div class="relative h-[844px]', '<section data-sc-act="scrub" data-sc-span="3" class="relative').replace("</div>", "</section>");
    expect([one(scene), one(scene.replace('data-sc-act="scrub"', "")).includes("not 844px high")]).toEqual(["", true]);
  });

  it("tells the agent with the build, for an app only", async () => {
    expect((await build(createCanvasDoc(), { app: true })).out.screenProblems.join()).toMatch(/screen "camera": no way back/);
    expect((await build(createCanvasDoc(), {})).out.screenProblems).toBeUndefined();
  });
});
