import { addLayer, createCanvasDoc, createFrame, listFrames, LOCAL, ops, placeGenerationPlaceholder, remove, root } from "@stash/doc";
import { SITE_DIRECTION_PATTERN_MAX, SITE_DIRECTION_PATTERNS_MIN, SITE_DIRECTION_REFS_MAX, SITE_DIRECTION_SKIP_MAX, SITE_DIRECTION_TYPE_MAX, SITE_MAKER_TOOL_INPUTS } from "@stash/schema";
import { describe, expect, it } from "vitest";
import type { Doc } from "yjs";
import { normalHex, paletteCopies, paletteCopyWarnings } from "../src/maker/palette-copy";
import { handlers as H } from "../src/maker/site";
import { SELECTION_PAGE, TOOL_DESCRIPTIONS, TOOL_HANDLERS as T, type ToolContext } from "../src/tools";
import { callMcpTool, jsonRes, MAKE_D as MAKE, makeSiteFrame, makeTestCtx, parseUntrusted as parse, siteMake, siteRead, siteState, siteVersion, withMcpClient, type ApiCall, type RouteFn } from "./helpers";

const A = ["#FF6F59", "#254441", "#F2E8CF"], B = ["#C6F432", "#111111", "#F5F5F5"];
const ITEMS: Record<string, { kind: string; colors?: string[] }> = { it_a: { kind: "image", colors: A }, it_b: { kind: "image", colors: B }, it_f: { kind: "font-family" }, it_m: { kind: "motion" }, it_p: { kind: "palette", colors: A } };
for (let i = 0; i < 22; i++) ITEMS[`it_${i}`] = { kind: "image", colors: [] };

const readView = (colors: string[], palette: string[] = [], over: { rev?: number; makeId?: string; truncated?: boolean; translucent?: readonly string[]; translucentPalette?: readonly number[] } = {}) =>
  siteRead({
    makeId: over.makeId ?? MAKE, rev: over.rev ?? 1, pages: [{ path: "index", title: "Home", sections: [] }], fragments: [],
    theme: { palette, fonts: [], colors: colors.map((rgb) => ({ rgb, count: 1, ...(over.translucent?.includes(rgb) ? { translucent: true } : {}) })), named: [], ...(over.translucentPalette ? { translucentPalette: [...over.translucentPalette] } : {}), ...(over.truncated ? { truncated: true } : {}) },
  });

const pagesOf = (keys = ["hero", "work", "contact"]) => [{ path: "index", title: "Home", sections: keys.map((key) => ({ key, name: key, html: `<section class="p-8"><h2>${key}</h2></section>` })) }];
const SECTIONS = [{ key: "hero", pattern: "split hero" }, { key: "work", pattern: "masonry grid" }, { key: "contact", pattern: "centred card" }];
const dir = (over: object = {}) => ({ refs: [{ itemId: "it_a", takes: ["palette", "mood"] }, { itemId: "it_b", skip: "its layout fights the brief" }], palette: { source: "derived", from: "it_a" }, typePair: { display: "Fraunces", body: "Inter" }, spacing: "regular", sections: SECTIONS, ...over });
const buildIn = (direction?: object, extra: object = {}) => ({ title: "Drop", pages: pagesOf(), ...(direction ? { direction } : {}), ...extra }) as never;

type ItemAnswer = (id: string) => [number, unknown] | "network" | undefined;
function makeDirCtx(opts: { itemIds: string[]; canvas?: Doc; selected?: string[]; theme?: { colors: string[]; palette?: string[] }; routes?: Record<string, RouteFn>; items?: ItemAnswer }) {
  const routes: Record<string, RouteFn> = { "POST /makes": (c) => [201, { make: siteMake(c.body.frameId) }], [`POST /makes/${MAKE}/site/build`]: () => [200, { state: siteState({ rev: 1 }), version: siteVersion(1) }], [`GET /makes/${MAKE}/site`]: () => [200, readView(opts.theme?.colors ?? [], opts.theme?.palette)], ...opts.routes };
  const calls: ApiCall[] = [];
  const { ctx } = makeTestCtx({
    canvas: opts.canvas ?? createCanvasDoc(), selected: opts.selected, itemIds: opts.itemIds,
    api: async (path, init) => {
      const c: ApiCall = { path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(c);
      const m = /^\/items\/([^/?]+)(?:\?use=make)?$/.exec(path);
      if (m && c.method === "GET") {
        const id = decodeURIComponent(m[1]!), over = opts.items?.(id);
        if (over === "network") throw new TypeError("fetch failed");
        if (over) return jsonRes(...over);
        return ITEMS[id] ? jsonRes(200, { item: { id, ...ITEMS[id] } }) : jsonRes(404, { error: "not found" });
      }
      const r = routes[`${c.method} ${path.split("?")[0]}`];
      return r ? jsonRes(...r(c)) : jsonRes(404, { error: "not found" });
    },
  });
  return { ctx, calls };
}

async function expectRefused(ctx: ToolContext, calls: ApiCall[], doc: Doc, arg: never, why: RegExp) {
  const frames = listFrames(doc).length;
  await expect(H.build_site(ctx, arg)).rejects.toThrow(why);
  expect([ctx.budget.maker?.siteBuilds ?? 0, ctx.budget.maker?.nodes ?? 0, listFrames(doc).length, calls.filter((c) => c.method !== "GET"), calls.every((c) => c.path.startsWith("/items/"))]).toEqual([0, 0, frames, [], true]);
}

describe("direction with nothing selected", () => {
  const canvasWith = (...ids: string[]) => { const doc = createCanvasDoc(); ids.forEach((itemId, i) => ops.placeItem(doc, { itemId, itemKind: "image", x: i * 300, y: 0 }, LOCAL)); return doc; };

  it("takes the canvas items the chat calls references, and only those", async () => {
    const doc = canvasWith("it_a", "it_b", "it_0"), ok = makeDirCtx({ canvas: doc, itemIds: [] });
    expect(parse(await H.build_site(ok.ctx, buildIn(dir())))).toMatchObject({ rev: 1, direction: dir() });
    // the ones named are read, not the whole canvas, and one left out is no fault
    expect(ok.calls.filter((c) => c.path.startsWith("/items/")).map((c) => c.path)).toEqual(["/items/it_a?use=make", "/items/it_b?use=make"]);

    const off = makeDirCtx({ canvas: doc, itemIds: [] });
    await expectRefused(off.ctx, off.calls, doc, buildIn(dir({ refs: [...dir().refs, { itemId: "it_1", takes: ["mood"] }] })), /names it_1, not usable here: nothing is selected/);
    const bare = makeDirCtx({ canvas: doc, itemIds: [] });
    expect(parse(await H.build_site(bare.ctx, buildIn()))).toMatchObject({ rev: 1 });
  });

  it("does not widen a real selection to the canvas", async () => {
    const doc = canvasWith("it_a", "it_b"), c = makeDirCtx({ canvas: doc, itemIds: ["it_a"] });
    await expectRefused(c.ctx, c.calls, doc, buildIn(dir()), /names it_b, not in the selection/);
  });

  it("refuses an item that is gone, or that this run may not build from, before anything is written", async () => {
    for (const answer of [[404, { error: "not found" }], [403, { error: "a mock placeholder is not a real image and cannot be used: it_b", code: "source_not_found" }], [403, { error: "not allowed", code: "source_not_found" }]] as [number, unknown][]) {
      const doc = canvasWith("it_a", "it_b"), c = makeDirCtx({ canvas: doc, itemIds: [], items: (id) => (id === "it_b" ? answer : undefined) });
      await expectRefused(c.ctx, c.calls, doc, buildIn(dir()), /names it_b, not usable here/);
    }
  });

  it("counts a selected frame or a picture still being made as a selection", async () => {
    const doc = canvasWith("it_a", "it_b"), frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Ad", x: 0, y: 1200 }, LOCAL);
    const pending = placeGenerationPlaceholder(doc, { itemId: "it_0", jobId: "job_1", name: "Pending", width: 120, height: 120, x: 0, y: 2400 }, "agent:chat");
    for (const selected of [[frame], [pending]]) {
      const c = makeDirCtx({ canvas: doc, itemIds: [], selected });
      await expectRefused(c.ctx, c.calls, doc, buildIn(dir()), /names it_a, it_b, not in the selection/);
    }
  });

  it("takes a picture that sits in a frame", async () => {
    const doc = canvasWith("it_a"), frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Ad", x: 0, y: 1200 }, LOCAL);
    addLayer(doc, { frameId: frame, itemId: "it_b", itemKind: "image", part: null, media: { root: "store", path: "it_b/img.png" }, mediaKind: "image", x: 0, y: 0, width: 100, height: 100 }, LOCAL);
    const c = makeDirCtx({ canvas: doc, itemIds: [] });
    expect(parse(await H.build_site(c.ctx, buildIn(dir())))).toMatchObject({ rev: 1 });
  });

  it("refuses a list that is too long for its length alone", async () => {
    const doc = canvasWith("it_a"), c = makeDirCtx({ canvas: doc, itemIds: [] });
    const refs = [...dir().refs.slice(0, 1), ...Array.from({ length: SITE_DIRECTION_REFS_MAX }, (_, i) => ({ itemId: `more_${i}`, takes: ["mood"] }))];
    const why = await H.build_site(c.ctx, buildIn(dir({ refs }))).then(() => "built", (e: Error) => e.message);
    expect(why).toMatch(/at most/); expect(why).not.toMatch(/not usable here/); expect(c.calls).toEqual([]);
  });

  it("checks a sequence and a copied palette as it does for a selection", async () => {
    const doc = canvasWith("it_a", "it_0", "it_1"), refs = [{ itemId: "it_a", sequence: ["it_a", "it_0", "it_1"], takes: ["palette"] }];
    const c = makeDirCtx({ canvas: doc, itemIds: [], theme: { colors: A } });
    expect(parse(await H.build_site(c.ctx, buildIn(dir({ refs })))).warnings.join()).toMatch(/closely matches reference it_a/);
  });
});

describe("paletteCopy & direction rules", () => {
  const ref = (id: string, colors: string[], kind = "image") => ({ id, kind, colors });
  const shift = (hex: string, d: number) => `#${(parseInt(hex.slice(1, 3), 16) - d).toString(16).padStart(2, "0")}${hex.slice(3)}`;

  it("paletteCopy normalizes hex, checks chromatic closeness, alpha, neutrals and exempt kinds", () => {
    expect(paletteCopyWarnings(["#ffffff", ...A, "#000000"], [ref("it_a", A)])).toEqual(["palette closely matches reference it_a (#ff6f59, #254441, #f2e8cf); derive it unless the person asked for the exact colours"]);
    expect([normalHex("#abc"), normalHex("#FF6F59ff"), normalHex("#FF6F5980")]).toEqual(["#aabbcc", "#ff6f59", null]);
    const expA = ["#ff6f59", "#254441", "#f2e8cf"];
    for (const [got, want] of [
      [paletteCopies(["#f65", "#244", "#fec"], A), expA], [paletteCopies(A.map((c) => `${c}FF`), A), expA],
      [paletteCopies(A, A.map((c) => `${c}ff`)), expA], [paletteCopies(A.map((c) => `${c}80`), A), []],
      [paletteCopyWarnings(A, [ref("it_a", A.map((c) => `${c}80`))]), []], [paletteCopyWarnings(["#111111", "#F5F5F5"], [ref("it_b", B)]), []],
      [paletteCopies(["#DAD7CD", "#111111"], ["#DAD7CD", "#111111"]), []], [paletteCopies(A.map((c) => shift(c, 17)), A), []],
      [paletteCopies(A.map((c) => shift(c, 16)), A), expA], [paletteCopies(["#FF6F59", "#000000"], A), []], [paletteCopies(["#ff6f59"], A), []],
      [paletteCopies(["#808080", "#999999"], ["#907070", "#a98989"]), []], [paletteCopies(["#887070", "#a18989"], ["#907070", "#a98989"]), []],
      [paletteCopies(["#897070", "#a28989"], ["#907070", "#a98989"]), ["#907070", "#a98989"]], [paletteCopies(["#A04040"], ["#A03030", "#A05050"]), ["#a03030", "#a05050"]],
    ] as const) expect(got).toEqual(want);
    for (const kind of ["palette", "brand-guideline", "design-kit"]) expect(paletteCopyWarnings(A, [ref("it_p", A, kind)])).toEqual([]);
    expect(paletteCopyWarnings(A, [ref("it_a", A, "link")])).toHaveLength(1);
  });

  it("enforces coverage, palette/section/pattern rules, item lookup failures, and copy warnings on build_site & change_site", async () => {
    const doc = createCanvasDoc(), c4 = () => makeDirCtx({ canvas: doc, itemIds: ["it_a", "it_b", "it_f", "it_m"] });
    for (const [arg, why] of [
      [buildIn(), /direction is required: the selection holds the references it_a, it_b/],
      [buildIn(dir({ refs: [{ itemId: "it_a", takes: ["palette"] }] })), /direction\.refs leaves out the selected references it_b/],
      [buildIn(dir({ refs: [...dir().refs, { itemId: "it_x", takes: ["mood"] }] })), /direction\.refs names it_x, not in the selection/],
    ] as const) { const c = c4(); await expectRefused(c.ctx, c.calls, doc, arg, why); }
    const ok = c4();
    expect(parse(await H.build_site(ok.ctx, buildIn(dir())))).toMatchObject({ rev: 1, direction: dir() });
    expect(ok.ctx.budget.maker?.siteBuilds).toBe(1);

    const all22 = Array.from({ length: 22 }, (_, i) => `it_${i}`), ids = ["it_0", "it_0", ...all22], refs22 = all22.map((itemId) => ({ itemId, takes: ["mood"] }));
    const p22 = makeDirCtx({ canvas: doc, itemIds: ids });
    parse(await H.build_site(p22.ctx, buildIn(dir({ refs: refs22, palette: { source: "default" } }))));
    expect(p22.calls.filter((x) => x.path.startsWith("/items/")).map((x) => x.path)).toEqual(all22.map((id) => `/items/${id}`));
    const part = makeDirCtx({ canvas: doc, itemIds: ids });
    await expectRefused(part.ctx, part.calls, doc, buildIn(dir({ refs: refs22.slice(0, 20), palette: { source: "default" } })), /leaves out the selected references it_20, it_21/);

    const fr = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
    const selF = makeDirCtx({ canvas: doc, itemIds: ["it_a"], selected: [fr] });
    await expectRefused(selF.ctx, selF.calls, doc, buildIn(undefined, { frameId: fr }), /direction is required/);
    const stF = makeDirCtx({ canvas: doc, itemIds: ["it_a"], selected: [fr] });
    stF.ctx.config.context.siteStart = { frameId: fr, makeId: null };
    await expectRefused(stF.ctx, stF.calls, doc, buildIn(), /direction is required/);

    const none = makeDirCtx({ itemIds: [] }), outNone = parse(await H.build_site(none.ctx, buildIn()));
    expect([outNone.rev, outNone.direction, none.calls.map((x) => `${x.method} ${x.path}`)]).toEqual([1, undefined, ["POST /makes", `POST /makes/${MAKE}/site/build`]]);
    expect(parse(await H.build_site(makeDirCtx({ itemIds: ["it_f", "it_m"] }).ctx, buildIn())).rev).toBe(1);

    for (const [over, why, customPages] of [
      [{ refs: [{ itemId: "it_a", takes: ["palette"] }, { itemId: "it_b", takes: ["palette", "type"] }] }, /at most one ref takes palette \(it_a, it_b\)/],
      [{ palette: { source: "derived" } }, /direction\.palette\.from is required for source "derived"/],
      [{ palette: { source: "exact" } }, /direction\.palette\.from is required for source "exact"/],
      [{ palette: { source: "derived", from: "it_b" } }, /direction\.palette\.from \(it_b\) must name the ref whose takes holds palette/],
      [{ palette: { source: "given", from: "not-selected" } }, /palette\.from \(not-selected\) must name the ref whose takes holds palette/],
      [{ palette: { source: "default", from: "not-selected" } }, /palette\.from \(not-selected\) must name the ref whose takes holds palette/],
      [{ sections: SECTIONS.slice(0, 2) }, /must name every section key once; missing contact/],
      [{ sections: [...SECTIONS, { key: "faq", pattern: "accordion" }] }, /must name every section key once; not a section: faq/],
      [{ sections: [...SECTIONS, SECTIONS[0]] }, /must name every section key once; twice: hero/],
      [{ sections: ["hero", "work", "about", "contact"].map((key, i) => ({ key, pattern: i % 2 ? "Grid " : "grid-less split" })) }, /use at least 3 different patterns \(2 now\)/, pagesOf(["hero", "work", "about", "contact"])],
      [{ sections: ["hero", "work", "about", "contact"].map((key, i) => ({ key, pattern: i % 2 ? "Split" : " split" })) }, /use at least 3 different patterns \(1 now\)/, pagesOf(["hero", "work", "about", "contact"])],
      [{}, /direction\.sections: give every section a key/, [{ path: "index", title: "Home", sections: [{ name: "Hero", html: "<p>x</p>" }] }]],
    ] as [object, RegExp, unknown?][]) {
      const c = makeDirCtx({ canvas: doc, itemIds: ["it_a", "it_b"] });
      await expectRefused(c.ctx, c.calls, doc, { title: "Drop", pages: customPages ?? pagesOf(), direction: dir(over) } as never, why);
    }

    expect(parse(await H.build_site(makeDirCtx({ itemIds: ["it_a", "it_b"] }).ctx, { title: "Drop", pages: pagesOf(["hero", "work", "about", "contact"]), direction: dir({ sections: ["hero", "work", "about", "contact"].map((key, i) => ({ key, pattern: ["split", "grid", "card", "grid"][i]! })) }) } as never)).rev).toBe(1);
    expect(parse(await H.build_site(makeDirCtx({ itemIds: ["it_a", "it_b"] }).ctx, { title: "Drop", pages: pagesOf(["hero", "work"]), direction: dir({ sections: SECTIONS.slice(0, 2) }) } as never)).rev).toBe(1);
    expect(parse(await H.build_site(makeDirCtx({ itemIds: ["it_a", "it_b"] }).ctx, buildIn(dir({ palette: { source: "given", from: "it_a" } }), { palette: A }))).rev).toBe(1);
    expect(parse(await H.build_site(makeDirCtx({ itemIds: ["it_a", "it_b"] }).ctx, buildIn(dir({ refs: [{ itemId: "it_a", skip: "too busy" }, { itemId: "it_b", skip: "wrong mood" }], palette: { source: "default" } })))).warnings).toContain("every selected reference was skipped: too busy; wrong mood");
    expect(parse(await H.build_site(makeDirCtx({ itemIds: ["it_a", "it_f"] }).ctx, buildIn(dir({ refs: [{ itemId: "it_a", skip: "wrong mood" }, { itemId: "it_f", takes: ["type"] }], palette: { source: "default" } })))).warnings).toContain("every selected reference was skipped: wrong mood");
    expect(parse(await H.build_site(makeDirCtx({ itemIds: ["it_a", "it_gone"], items: (id) => (id === "it_gone" ? [404, { error: "not found" }] : undefined) }).ctx, buildIn(dir({ refs: [{ itemId: "it_a", takes: ["palette"] }] })))).rev).toBe(1);
    for (const ans of [() => [503, { error: "busy" }], () => "network", () => [200, { nope: true }], () => [200, { item: { kind: "", colors: A } }]] as ItemAnswer[]) {
      const c = makeDirCtx({ canvas: doc, itemIds: ["it_a"], items: (id) => (id === "it_a" ? ans(id) : undefined) });
      await expectRefused(c.ctx, c.calls, doc, buildIn(), /could not read selected item it_a.*try again.*Nothing was built\./);
    }

    const given = makeDirCtx({ itemIds: ["it_a", "it_b"], theme: { colors: A, palette: A } });
    const gOut = parse(await H.build_site(given.ctx, buildIn(dir({ refs: [{ itemId: "it_a", takes: ["layout"] }, { itemId: "it_b", takes: ["mood"] }], palette: { source: "given" } }), { palette: A })));
    expect([given.calls.find((c) => c.path.endsWith("/site/build"))!.body.spec.palette, gOut.warnings, given.calls.some((c) => c.path.includes("view=read"))]).toEqual([A, [], false]);

    const warn = "palette closely matches reference it_a (#ff6f59, #254441, #f2e8cf); derive it unless the person asked for the exact colours";
    expect(parse(await H.build_site(makeDirCtx({ itemIds: ["it_a", "it_b"], theme: { colors: A, palette: A } }).ctx, buildIn(dir(), { palette: A }))).warnings).toEqual([warn]);
    expect(parse(await H.build_site(makeDirCtx({ itemIds: ["it_a"], theme: { colors: A } }).ctx, buildIn(dir({ refs: [{ itemId: "it_a", takes: ["palette"] }], palette: { source: "exact", from: "it_a" } })))).warnings).toEqual([]);
    const kit = makeDirCtx({ itemIds: ["it_p"], theme: { colors: A } });
    expect([parse(await H.build_site(kit.ctx, buildIn(dir({ refs: [{ itemId: "it_p", takes: ["palette"] }], palette: { source: "derived", from: "it_p" } })))).warnings, kit.calls.some((c) => c.path.includes("view=read"))]).toEqual([[], false]);
    expect(parse(await H.build_site(makeDirCtx({ itemIds: ["it_a", "it_b"], theme: { colors: ["#E0604F", "#2F5A56"], palette: ["#E0604F"] } }).ctx, buildIn(dir(), { palette: A }))).warnings).toEqual([]);

    const withRead = (palette: string[], colors: string[], over: Parameters<typeof readView>[2]) =>
      makeDirCtx({ itemIds: ["it_a", "it_b"], routes: { [`GET /makes/${MAKE}/site`]: () => [200, readView(colors, palette, over)] } }).ctx;
    for (const over of [{ rev: 2 }, { makeId: "m_" + "e".repeat(32) }]) expect(parse(await H.build_site(withRead([], A, over), buildIn(dir()))).warnings).toEqual(["palette copy check skipped: the site changed"]);
    expect(parse(await H.build_site(withRead([], A, { truncated: true }), buildIn(dir()))).warnings).toEqual([expect.stringContaining("palette closely matches reference it_a"), "palette copy check incomplete: the site's theme was cut to fit"]);
    const w2 = "palette closely matches reference it_a (#ff6f59, #254441); derive it unless the person asked for the exact colours";
    for (const [pal, col, over, want] of [
      [[], A, { translucent: A }, []], [[], A, { translucent: [A[2]!] }, [w2]], [A, [], { translucentPalette: [0, 1, 2] }, []],
      [A, [], { translucentPalette: [2] }, [w2]], [[A[0]!, A[0]!, A[1]!], [], { translucentPalette: [0] }, [w2]],
      [A, [A[0]!], { translucentPalette: [0, 1] }, ["palette closely matches reference it_a (#ff6f59, #f2e8cf); derive it unless the person asked for the exact colours"]],
    ] as const) expect(parse(await H.build_site(withRead([...pal], [...col], over), buildIn(dir()))).warnings).toEqual(want);

    const bound = (colors: string[], items?: ItemAnswer, readRoute?: RouteFn) => {
      const { doc: d, frame } = makeSiteFrame();
      return { frame, ...makeDirCtx({ canvas: d, itemIds: ["it_a"], selected: [frame], items, routes: { [`GET /makes/${MAKE}/site`]: (c) => (c.path.includes("view=read") ? (readRoute ?? (() => [200, readView(colors, [], { rev: 4 })]))(c) : [200, siteState({ rev: 3, frameId: frame })]), [`POST /makes/${MAKE}/site/change`]: (c) => [200, { state: siteState({ rev: c.body.expectRev + 1, frameId: frame }), version: siteVersion(c.body.expectRev + 1, "edit") }] } }) };
    };
    const recolor = (to: string[]) => [{ op: "palette" as const, recolor: to.map((t, i) => ({ from: ["#111111", "#222222", "#333333"][i]!, to: t })) }];
    const b1 = bound(A); expect(parse(await H.change_site(b1.ctx, { frameId: b1.frame, expectRev: 3, ops: recolor(A) } as never))).toMatchObject({ rev: 4, warnings: [warn] });
    const b2 = bound(["#E0604F", "#2F5A56", "#E6DCC0"]); expect(parse(await H.change_site(b2.ctx, { frameId: b2.frame, expectRev: 3, ops: recolor(["#E0604F", "#2F5A56", "#E6DCC0"]) } as never)).warnings).toEqual([]);
    const b3 = bound(A); parse(await H.change_site(b3.ctx, { frameId: b3.frame, expectRev: 3, ops: [{ op: "remove_section", key: "hero" }] } as never)); expect(b3.calls.some((c) => c.path.startsWith("/items/") || c.path.includes("view=read"))).toBe(false);
    const b4 = bound(A, (id) => (id === "it_a" ? [503, { error: "busy" }] : undefined)); expect(parse(await H.change_site(b4.ctx, { frameId: b4.frame, expectRev: 3, ops: recolor(A) } as never)).warnings).toEqual([expect.stringMatching(/^palette copy check skipped: /)]);
    const b5 = bound(A, undefined, () => [200, readView(A, [], { rev: 5 })]); expect(parse(await H.change_site(b5.ctx, { frameId: b5.frame, expectRev: 3, ops: recolor(A) } as never)).warnings).toEqual(["palette copy check skipped: the site changed"]);
  });
});

describe("M15: >20 refs, shared selection resolver, combined errors and sequences", () => {
  function makeRefCtx(selected: readonly string[], opts: { allowBuild?: boolean; picks?: string[]; layers?: string[]; placeholders?: string[]; kinds?: Record<string, string>; gone?: readonly string[] } = {}) {
    const doc = createCanvasDoc(), nodeIds: string[] = [], calls: ApiCall[] = [];
    selected.forEach((itemId, i) => nodeIds.push(ops.placeItem(doc, { itemId, itemKind: "image", x: i * 100, y: 0, width: 80, height: 80, cache: { title: `Ref ${i + 1}`, cover: null, width: 80, height: 80 } }, LOCAL)));
    if (opts.layers?.length) {
      const fid = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Syn frame", x: 0, y: 1200 }, LOCAL);
      opts.layers.forEach((itemId, k) => nodeIds.push(addLayer(doc, { frameId: fid, itemId, itemKind: "image", part: null, media: { root: "store", path: `${itemId}/img.png` }, mediaKind: "image", x: k * 10, y: 0, width: 100, height: 100 }, LOCAL)));
    }
    (opts.placeholders ?? []).forEach((itemId, k) => nodeIds.push(placeGenerationPlaceholder(doc, { itemId, jobId: `job_${k}`, name: "Pending", width: 120, height: 120, x: k * 200, y: 2400 }, "agent:chat")));
    const { ctx } = makeTestCtx({
      canvas: doc, selected: nodeIds, itemIds: [...selected],
      context: opts.picks?.length ? { picks: opts.picks.map((itemId) => ({ itemId, role: "component" as const })) } : undefined,
      api: async (path, init) => {
        const method = init?.method ?? "GET", body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ method, path, body });
        if (path.startsWith("/items/")) { const id = decodeURIComponent(path.slice(7)); return opts.gone?.includes(id) ? jsonRes(404, { error: "not found" }) : jsonRes(200, { item: { id, kind: opts.kinds?.[id] ?? "image", title: id, tags: [], colors: ["#112233", "#ddeeff"] } }); }
        if (method === "POST" && path === "/agent/view") return jsonRes(200, { images: (body.items ?? []).map((i: { itemId: string; part?: string | null }) => ({ itemId: i.itemId, part: i.part ?? null, title: i.itemId, width: 100, height: 100, data: "AA==", mimeType: "image/jpeg" })), skipped: [] });
        if (opts.allowBuild) {
          if (method === "POST" && path === "/makes") return jsonRes(201, { make: siteMake(body.frameId) });
          if (method === "POST" && path === `/makes/${MAKE}/site/build`) return jsonRes(200, { state: siteState({ rev: 1, spec: body.spec }), version: siteVersion(1) });
          if (method === "GET" && path.startsWith(`/makes/${MAKE}/site`)) return jsonRes(200, readView([]));
        }
        return jsonRes(500, { error: "unexpected" });
      },
    });
    return { ctx, nodeIds, calls };
  }
  const idsN = (n: number, pfx = "item") => Array.from({ length: n }, (_, i) => `${pfx}-${String(i + 1).padStart(2, "0")}`);
  const sampleDir = (over: object = {}) => ({ title: "Sample Site", pages: pagesOf(), direction: { refs: [], palette: { source: "default" }, typePair: { display: "Inter", body: "Inter" }, spacing: "regular", sections: [{ key: "hero", pattern: "full-bleed hero" }, { key: "work", pattern: "editorial grid" }, { key: "contact", pattern: "split footer" }], ...over } });

  it("handles >20 refs, 38-ref build, frozen selection, combined errors and sequence entries", async () => {
    const ids25 = idsN(25), chosen = [...ids25.slice(0, 19), ids25[24]!];
    expect(await H.build_site(makeRefCtx(ids25).ctx, sampleDir({ refs: chosen.map((itemId, i) => ({ itemId, takes: [i === 0 ? "palette" : "mood"] })), palette: { source: "derived", from: chosen[0] } }) as never).catch((e: Error) => e.message)).not.toMatch(/not in the selection/);
    expect(SITE_MAKER_TOOL_INPUTS.build_site.safeParse(sampleDir({ refs: [{ itemId: "item-01", takes: ["mood"] }], sections: [{ key: "hero", pattern: "asymmetric editorial hero with kinetic headline" }, { key: "work", pattern: "two-column gallery" }, { key: "contact", pattern: "minimal footer" }] })).success).toBe(true);
    const errAll = await H.build_site(makeRefCtx(idsN(3)).ctx, sampleDir({ refs: [{ itemId: "item-01", takes: ["mood"] }, { itemId: "item-02", takes: ["layout"] }], sections: ["hero", "work", "contact"].map((key) => ({ key, pattern: "centered" })) }) as never).catch((e: Error) => e.message);
    expect(errAll).toMatch(/leaves out[\s\S]*different patterns|different patterns[\s\S]*leaves out/);

    const ids38 = idsN(38), c38 = makeRefCtx(ids38, { allowBuild: true });
    const p1 = parse(await T.get_selection(c38.ctx, {} as never)), p2 = parse(await T.get_selection(c38.ctx, { offset: p1.nextOffset } as never));
    expect([...p1.items, ...p2.items].map((i: { id: string }) => i.id)).toEqual(ids38);
    expect(parse(await H.build_site(c38.ctx, SITE_MAKER_TOOL_INPUTS.build_site.parse(sampleDir({ refs: ids38.map((itemId, i) => (i < 8 ? { itemId, takes: ["mood"] } : { itemId, skip: "reserved" })) })))).direction.refs).toHaveLength(38);

    const shared = makeRefCtx(["item-01"], { allowBuild: true, picks: ["pick-01"], layers: ["layer-01"], placeholders: ["pending-01"] });
    expect(parse(await T.get_selection(shared.ctx, {} as never)).items.map((i: { id: string }) => i.id)).toEqual(["item-01", "pick-01", "layer-01"]);
    remove(shared.ctx.canvas!, [shared.nodeIds[1]!], LOCAL);
    expect(parse(await H.build_site(shared.ctx, SITE_MAKER_TOOL_INPUTS.build_site.parse(sampleDir({ refs: [{ itemId: "item-01", takes: ["mood"] }, { itemId: "pick-01", takes: ["layout"] }, { itemId: "layer-01", takes: ["imagery"] }] })))).rev).toBe(1);

    const fv = makeRefCtx([], { allowBuild: true, layers: ["layer-orig"] });
    expect(((await T.view_items(fv.ctx, {} as never)) as { meta: { shown: { itemId: string }[] } }).meta.shown.map((s) => s.itemId)).toEqual(["layer-orig"]);
    fv.ctx.canvas!.transact(() => (root(fv.ctx.canvas!, "artboards").get(fv.nodeIds[0]!) as { set(k: string, v: unknown): void }).set("itemId", "layer-next"), LOCAL);
    expect(parse(await H.build_site(fv.ctx, SITE_MAKER_TOOL_INPUTS.build_site.parse(sampleDir({ refs: [{ itemId: "layer-orig", takes: ["mood"] }] })))).rev).toBe(1);
    expect(parse(await T.get_selection(fv.ctx, {} as never)).items.map((i: { id: string }) => i.id)).toEqual(["layer-next"]);

    const layers21 = Array.from({ length: 21 }, (_, i) => `layer-${String(i).padStart(2, "0")}`), f20 = makeRefCtx([], { allowBuild: true, layers: layers21 });
    expect(parse(await T.get_selection(f20.ctx, { offset: 20 } as never)).items.map((i: { id: string }) => i.id)).toEqual(["layer-20"]);
    f20.ctx.canvas!.transact(() => (root(f20.ctx.canvas!, "artboards").get(f20.nodeIds[20]!) as { set(k: string, v: unknown): void }).set("itemId", "layer-next"), LOCAL);
    expect(parse(await H.build_site(f20.ctx, SITE_MAKER_TOOL_INPUTS.build_site.parse(sampleDir({ refs: layers21.map((itemId) => ({ itemId, takes: ["mood"] })) })))).rev).toBe(1);
    const rp1 = parse(await T.get_selection(f20.ctx, {} as never));
    expect(parse(await T.get_selection(f20.ctx, { offset: rp1.nextOffset } as never)).items.map((i: { id: string }) => i.id)).toEqual(["layer-next"]);

    const baseRefs = [{ itemId: "item-01", takes: ["mood"] }, { itemId: "item-02", takes: ["layout"] }, { itemId: "unknown-alpha", takes: ["mood"] }, { itemId: "unknown-beta", takes: ["imagery"] }];
    for (const [count, rawArgs, must] of [
      [2, sampleDir({ refs: baseRefs, sections: [{ key: "hero", pattern: "p".repeat(SITE_DIRECTION_PATTERN_MAX + 15) }, { key: "work", pattern: "editorial grid" }, { key: "contact", pattern: "split footer" }] }), [String(SITE_DIRECTION_PATTERN_MAX + 15), String(SITE_DIRECTION_PATTERN_MAX)]],
      [2, sampleDir({ refs: [{ itemId: "item-01", skip: "s".repeat(SITE_DIRECTION_SKIP_MAX + 1) }, ...baseRefs.slice(1)] }), [String(SITE_DIRECTION_SKIP_MAX + 1), String(SITE_DIRECTION_SKIP_MAX)]],
      [2, sampleDir({ refs: baseRefs, typePair: { display: "Inter", body: "b".repeat(SITE_DIRECTION_TYPE_MAX + 1) } }), ["typePair.body", String(SITE_DIRECTION_TYPE_MAX + 1), String(SITE_DIRECTION_TYPE_MAX)]],
      [2, sampleDir({ refs: [{ itemId: "item-01", takes: ["mood"] }, { itemId: "item-01", takes: ["type"] }, ...baseRefs.slice(1)] }), ["item-01", "more than once"]],
      [SITE_DIRECTION_REFS_MAX - 1, sampleDir({ refs: [...idsN(SITE_DIRECTION_REFS_MAX - 1).map((itemId) => ({ itemId, takes: ["mood"] })), { itemId: "unknown-alpha", takes: ["mood"] }, { itemId: "unknown-beta", takes: ["imagery"] }] }), [String(SITE_DIRECTION_REFS_MAX + 1), String(SITE_DIRECTION_REFS_MAX)]],
    ] as const) {
      const ids = idsN(count), dCtx = makeRefCtx(ids).ctx, mCtx = makeRefCtx(ids).ctx;
      const dErr = await H.build_site(dCtx, SITE_MAKER_TOOL_INPUTS.build_site.parse(rawArgs)).catch((e: Error) => e.message);
      const res = await callMcpTool(mCtx, "build_site", rawArgs);
      expect([res.isError, dCtx.budget.maker?.siteBuilds ?? 0, mCtx.budget.maker?.siteBuilds ?? 0]).toEqual([true, 0, 0]);
      for (const msg of [dErr, res.text]) for (const tok of ["unknown-alpha", "unknown-beta", "not in the selection", ...must]) expect(msg).toContain(tok);
    }

    const REFS_A = idsN(10, "ref"), STILLS = idsN(18, "still"), REFS_B = Array.from({ length: 10 }, (_, i) => `ref-${String(i + 11).padStart(2, "0")}`), SELECTED = [...REFS_A, ...STILLS, ...REFS_B];
    const entries = (seq: readonly string[] = STILLS, extra: unknown[] = []) => {
      const plain = [...REFS_A, ...REFS_B].map((itemId, i) => (i % 3 === 2 ? { itemId, skip: "kept for a later riff" } : { itemId, takes: ["mood"] }));
      return [...plain.slice(0, 10), { itemId: seq[0], sequence: [...seq], takes: ["imagery", "palette"] }, ...plain.slice(10), ...extra];
    };
    const sArgs = (refs: unknown[], palette: object = { source: "derived", from: STILLS[0] }) => sampleDir({ refs, palette });
    const seq = makeRefCtx(SELECTED, { allowBuild: true }), r1 = await callMcpTool(seq.ctx, "build_site", sArgs(entries()));
    expect(r1.isError, r1.text).toBe(false);
    const out1 = parse(r1.text);
    expect([out1.direction.refs.length, new Set(out1.direction.refs.flatMap((r: { itemId: string; sequence?: string[] }) => r.sequence ?? [r.itemId]))]).toEqual([21, new Set(SELECTED)]);

    const flat = makeRefCtx(SELECTED, { allowBuild: true });
    expect((await callMcpTool(flat.ctx, "build_site", sArgs(SELECTED.map((itemId, i) => (i === 10 ? { itemId, takes: ["imagery", "palette"] } : { itemId, takes: ["mood"] })), { source: "derived", from: SELECTED[10] }))).isError).toBe(false);
    const bBody = (c: ApiCall[]) => c.find((x) => x.method === "POST" && x.path.endsWith("/site/build"))!.body;
    expect(bBody(seq.calls)).toEqual(bBody(flat.calls));
    expect(JSON.stringify(bBody(seq.calls))).not.toMatch(/sequence|direction/);
    expect((await callMcpTool(makeRefCtx(SELECTED, { allowBuild: true }).ctx, "build_site", sArgs(entries().map((r) => ((r as { sequence?: unknown }).sequence ? { itemId: STILLS[0], sequence: STILLS, skip: "too close" } : r)), { source: "default" }))).isError).toBe(false);

    for (const [sel, opts, arg, patterns] of [
      [SELECTED, {}, sArgs(entries([...STILLS.slice(0, 5), STILLS[3]!, ...STILLS.slice(5)], [{ itemId: STILLS[7], takes: ["layout"] }])), [/more than once/, new RegExp(STILLS[3]!), new RegExp(STILLS[7]!), /Nothing was built/]],
      [SELECTED, {}, sArgs(entries(STILLS.slice(0, 17))), [/leaves out/, new RegExp(STILLS[17]!)]],
      [SELECTED, {}, sArgs(entries([...STILLS.slice(0, 17), "still-99"])), [/still-99[^.]*not in the selection/, /leaves out[^.]*still-18/]],
      [[...SELECTED, "clip-01", "still-gone"], { kinds: { "clip-01": "video" }, gone: ["still-gone"] }, sArgs(entries([...STILLS, "clip-01", "still-gone"])), [/not a still image/, /clip-01/, /still-gone/]],
      [[...SELECTED, "clip-01"], { kinds: { "clip-01": "video" } }, sArgs(entries([STILLS[1]!, STILLS[0]!, STILLS[1]!, ...STILLS.slice(2, 16), "still-99", "clip-01"]).map((r) => ((r as { sequence?: unknown }).sequence ? { ...(r as object), itemId: STILLS[0] } : r)), { source: "derived", from: STILLS[1] }), [/more than once/, /leaves out[^.]*still-17/, /still-99[^.]*not in the selection/, /clip-01[^.]*not a still image/, /sequence must start with its itemId/, /palette\.from/]],
      [["sa", "sb", "sc", "sd"], {}, sArgs([{ itemId: "x-1", sequence: ["sa", "sb"], takes: ["mood"] }, { itemId: "x-1", sequence: ["sc", "sd"], takes: ["mood"] }], { source: "default" }), [/names x-1 more than once/, /names x-1, not in the selection/]],
    ] as const) {
      const c = makeRefCtx(sel, opts), res = await callMcpTool(c.ctx, "build_site", arg);
      expect([res.isError, c.ctx.budget.maker?.siteBuilds ?? 0, c.ctx.budget.maker?.nodes ?? 0, c.calls.filter((x) => x.method !== "GET")]).toEqual([true, 0, 0, []]);
      for (const p of patterns) expect(res.text).toMatch(p);
    }

    const run201 = Array.from({ length: 201 }, (_, i) => `still-${i + 1}`), c201 = makeRefCtx(run201);
    const bad201 = await callMcpTool(c201.ctx, "build_site", sArgs([{ itemId: run201[0], sequence: run201, takes: ["mood"] }], { source: "default" }));
    expect([bad201.isError, c201.calls]).toEqual([true, []]);
    expect(bad201.text).toMatch(/^MCP error -32602: Input validation error/);
    expect((await callMcpTool(makeRefCtx(run201.slice(0, 200), { allowBuild: true }).ctx, "build_site", sArgs([{ itemId: run201[0], sequence: run201.slice(0, 200), takes: ["mood"] }], { source: "default" }))).isError).toBe(false);

    const desc = await withMcpClient(makeRefCtx([]).ctx, async (cl) => (await cl.listTools()).tools.find((t) => t.name === "build_site")!.description ?? "");
    expect(desc.length).toBeLessThanOrEqual(4000);
    for (const s of [SITE_DIRECTION_REFS_MAX, SITE_DIRECTION_PATTERN_MAX, SITE_DIRECTION_SKIP_MAX, SITE_DIRECTION_TYPE_MAX, SITE_DIRECTION_PATTERNS_MIN]) expect(desc).toContain(String(s));
    expect(desc).toMatch(/ordered frames from one video.*sequence.*only the first[^.;]*palette\.from/s);
    expect(TOOL_DESCRIPTIONS.get_selection).toContain(String(SELECTION_PAGE));
  }, 20_000);
});
