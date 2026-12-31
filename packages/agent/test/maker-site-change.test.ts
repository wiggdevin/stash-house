import { createCanvasDoc, createFrame, LOCAL, setFrameMake, setLocked, showSitePages } from "@stash/doc";
import { AGENT_ACTIVE_TOOL_NAMES, MAKER_RUN_CAPS, SITE_MAKER_TOOL_INPUTS, SITE_READ_MAX_BYTES, SITE_READ_THEME_MAX_BYTES, describeFailure, markFailure, type SiteReadThemed as SiteRead } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { teach } from "../src/connect-guide";
import { failureOf } from "../src/errors";
import { cappedRead, descriptions, handlers as H, SITE_CHANGE_BODY_MAX } from "../src/maker/site";
import { registeredTools } from "../src/mcp-main";
import { TOOL_HANDLERS as T } from "../src/tools";
import { MAKE_D as MAKE, MAKE_E as OTHER, makeSiteFrame, makeTestCtx, parseUntrusted as parse, siteRead, siteState, siteVersion, type ApiCall, type RouteFn } from "./helpers";

const THEME: SiteRead["theme"] = {
  palette: ["#101010"],
  fonts: [{ itemId: "font_a", role: "display" }],
  colors: [{ rgb: "#1C1410", count: 9 }, { rgb: "#F5EDE3", count: 6 }, { rgb: "#C2562B", count: 2 }],
  named: [{ token: "text-white", count: 3, places: [{ page: "index", section: "@header" }, { page: "index", section: "hero" }] }],
};
const H1 = { stashId: "s0001", tag: "h1", text: "Hi", href: null, alt: null, classes: "font-serif text-5xl md:text-7xl" };
const read = (over: Partial<SiteRead> = {}) => siteRead({ fragments: [{ page: "index", part: "section", key: "hero", name: "Hero", elements: [H1] }], theme: THEME, ...over });
const okRoutes = (frame: string, r: SiteRead = read()): Record<string, RouteFn> => ({
  [`GET /makes/${MAKE}/site`]: (c) => (c.path.includes("view=read") ? [200, r] : [200, siteState({ rev: r.rev, frameId: frame })]),
  [`POST /makes/${MAKE}/site/change`]: (c) => [200, { state: siteState({ rev: c.body.expectRev + 1, frameId: frame }), version: siteVersion(c.body.expectRev + 1) }],
  [`POST /makes/${MAKE}/site/edit`]: (c) => [200, { state: siteState({ rev: c.body.rev + 1, frameId: frame }), version: siteVersion(c.body.rev + 1) }],
  [`POST /makes/${MAKE}/site/section`]: (c) => [200, { state: siteState({ rev: c.body.rev + 1, frameId: frame }), version: siteVersion(c.body.rev + 1) }],
});
const OPS = [{ op: "remove_section" as const, key: "hero" }];
const STYLE_OPS = [
  { op: "class" as const, page: "index", stashId: "s0001", remove: ["text-5xl", "md:text-7xl"], add: ["text-6xl", "md:text-8xl"] },
  { op: "palette" as const, colors: ["#112233"], recolor: [{ from: "#1C1410", to: "#0B1D2A" }] },
  { op: "fonts" as const, itemIds: ["font_a", "font_b"] },
  { op: "media" as const, page: "index", stashId: "s0002", src: "stash:img_1#assets[0]" },
];

describe("read_site and change_site", () => {
  it("registration, schemas and descriptions", () => {
    expect(AGENT_ACTIVE_TOOL_NAMES).toEqual(expect.arrayContaining(["read_site", "change_site"]));
    const cfg = makeTestCtx({ tools: AGENT_ACTIVE_TOOL_NAMES, mode: "open" }).ctx.config;
    expect(registeredTools(cfg)).toEqual(expect.arrayContaining(["read_site", "change_site"]));
    const g = registeredTools({ ...cfg, mode: "google" });
    expect(g).not.toContain("read_site");
    expect(g).not.toContain("change_site");

    const c = SITE_MAKER_TOOL_INPUTS.change_site, r = SITE_MAKER_TOOL_INPUTS.read_site;
    expect(c.safeParse({ frameId: "f", expectRev: 0, ops: OPS }).success).toBe(false);
    expect(c.safeParse({ frameId: "f", expectRev: 1, ops: [] }).success).toBe(false);
    expect(c.safeParse({ frameId: "f", expectRev: 1, ops: Array(51).fill(OPS[0]) }).success).toBe(false);
    expect(c.safeParse({ frameId: "f", makeId: MAKE, expectRev: 1, ops: OPS }).success).toBe(false);
    expect(c.safeParse({ frameId: "f", expectRev: 3, ops: STYLE_OPS }).success).toBe(true);
    expect(r.safeParse({ frameId: "f", page: "index", section: "@header" }).success).toBe(true);
    expect(r.safeParse({ frameId: "f", page: "index", stashId: "s0001" }).success).toBe(true);
    expect(r.safeParse({ frameId: "f", page: "index", stashId: "<h1>" }).success).toBe(false);
    expect(r.safeParse({ frameId: "f", page: "index", section: "Hero Section" }).success).toBe(false);
    expect(r.safeParse({ frameId: "f", makeId: MAKE }).success).toBe(false);

    for (const s of ['{op:"class",page,stashId,add?,remove?}', '{op:"palette",colors?,recolor?}', '{op:"fonts",itemIds}', '{op:"media",page,stashId,src}'])
      expect(descriptions.change_site).toContain(s);
    for (const re of [
      /operation 2 is the third/, /instead of a rebuild or section rewrite/,
      /needs_rebuild: .*tell the user a rebuild from that description is needed \(it drops hand edits\); never rebuild for a targeted change/,
      /Errors with a code end with \[code <code>, operation <n>\].*has no operation/, /an unchanged palette list with no effective recolor/,
      /no_effect: .*drops a pN or font slot a class still uses: remove or replace that class in the same batch/,
      /class_conflict: a token sets the same property at the same variant as one already there \(text-6xl beside text-5xl; p-4 with px-6, or text-5xl with md:text-7xl, is fine\): remove the competing class in the same op/,
      /recolor that would leave two equal classes on one element .* is refused too/,
      /bad_value: class: .*media or fonts: use a valid image or font-family item this run may use, not a section rewrite; recolor: .*\(unverified or not\): leave it out; tell the user it stays and a full change is incomplete/,
      /too many class changes: tell the user\. Never rebuild or silently change part\./,
      /collision: a second palette or fonts op in one call, or a second class or media op on one element \(repeated text\/attr ops: last wins\)/,
      /never a URL/, /swaps the source of one existing <img>.*to add an image or change the layout around it, replace its section with a section op/,
      /later remove_element deletes is still checked and can refuse/, /one edit unit per call, refused or not; read_site is free/,
    ]) expect(descriptions.change_site).toMatch(re);

    for (const re of [
      /truncated/, /never section or stashId without page \(refused: pass page as well\)/,
      /classesClipped:true and clipped:true .*the same in every detail read: a re-read shows no more, so report that limit/,
      /sectionsOmitted/, /unverified:true marks known-unsafe colours \(best effort\): never map them/,
      /media \(its stash:<itemId>#<part> reference, null/, /Page and whole-site reads have no classes/,
      /theme: palette .*fonts .*colors .*named .*theme\.truncated:true/, /wrapper or ambiguous id is refused/,
    ]) expect(descriptions.read_site).toMatch(re);
  });

  it("read_site filters, theme validation, refusals and rebind guard", async () => {
    const { doc, frame } = makeSiteFrame();
    const { ctx, calls } = makeTestCtx({ canvas: doc, selected: [frame], routes: okRoutes(frame) });
    await expect(H.read_site(ctx, { frameId: frame, stashId: "s0001" })).rejects.toThrow(/^a stashId filter needs its page: pass page as well$/);
    await expect(H.read_site(ctx, { frameId: frame, section: "hero" })).rejects.toThrow(/^a section filter needs its page: pass page as well$/);
    await expect(H.read_site(ctx, { frameId: frame, page: "index", section: "hero", stashId: "s0001" })).rejects.toThrow(/^narrow a read with section or stashId, not both$/);
    expect(calls).toEqual([]);

    const out = parse(await H.read_site(ctx, { frameId: frame, page: "index", stashId: "s0001" }), SITE_READ_MAX_BYTES);
    expect(calls.at(-1)!.path).toBe(`/makes/${MAKE}/site?view=read&page=index&stashId=s0001`);
    expect(out.fragments[0].elements).toEqual([H1]);
    expect(out.theme).toEqual(THEME);
    await H.read_site(ctx, { frameId: frame, page: "index", section: "@footer" });
    expect(calls.at(-1)!.path).toBe(`/makes/${MAKE}/site?view=read&page=index&section=%40footer`);
    expect(ctx.budget.maker?.siteEdits ?? 0).toBe(0);

    const { theme: _t, ...bare } = read();
    await expect(H.read_site(makeTestCtx({ canvas: doc, selected: [frame], routes: okRoutes(frame, bare as SiteRead) }).ctx, { frameId: frame })).rejects.toThrow(/^the site of frame .* could not be read\. Nothing was read\.$/);

    const bigTheme = { ...THEME, fonts: [0, 1, 2].map((i) => ({ itemId: String.fromCodePoint(0x4e00 + i).repeat(200), role: (["display", "body", "extra"] as const)[i]! })) };
    expect(Buffer.byteLength(JSON.stringify(bigTheme))).toBeGreaterThan(SITE_READ_THEME_MAX_BYTES);
    await expect(H.read_site(makeTestCtx({ canvas: doc, selected: [frame], routes: okRoutes(frame, read({ theme: bigTheme })) }).ctx, { frameId: frame })).rejects.toThrow(/could not be read\. Nothing was read\./);

    const refuse = makeTestCtx({ canvas: doc, selected: [frame], routes: { ...okRoutes(frame), [`GET /makes/${MAKE}/site`]: (c) => (c.path.includes("view=read") ? [409, { error: "the site has not been built yet" }] : [200, siteState({ rev: 3, frameId: frame })]) } });
    await expect(H.read_site(refuse.ctx, { frameId: frame })).rejects.toThrow(/^read_site: the site has not been built yet/);

    const rebind = makeTestCtx({ canvas: doc, selected: [frame], routes: okRoutes(frame), during: (c) => void (c.path.includes("view=read") && setFrameMake(doc, frame, OTHER, LOCAL)) });
    await expect(H.read_site(rebind.ctx, { frameId: frame })).rejects.toThrow(`the site of frame ${frame} changed while it was read. Nothing was read.`);
  });

  it("enforces authority, other-chat ownership, rebind checks, 1 MiB cap, edit budget and error codes", async () => {
    for (const tool of ["read_site", "change_site"] as const) {
      const { doc, frame } = makeSiteFrame();
      const bare = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 3000, y: 0 }, LOCAL);
      const [view] = showSitePages(doc, frame, [{ path: "about", title: "About" }], LOCAL);
      const run = (ctx: any, frameId: string) => (tool === "read_site" ? H.read_site(ctx, { frameId }) : H.change_site(ctx, { frameId, expectRev: 3, ops: OPS }));
      const codeOf = (p: Promise<unknown>) => p.then(() => "ok", (e) => describeFailure(tool, failureOf(e)).code);
      for (const [fid, sel, why, code] of [[frame, [], `frame ${frame} is not the unlocked own frame of a built site you made or the user selected: node ${frame} was not made by this agent and is not selected`, "not_editable"], [bare, [bare], `frame ${bare} has no site yet; build_site makes one`, "not_built"], [bare, [], `frame ${bare} has no site yet, and you cannot build one there: node ${bare} was not made by this agent and is not selected`, "not_built"], [view!, [view!], `frame ${view} is a page view; use the site's own frame`, "wrong_node_type"], ["gone", [], "that frame is not on this canvas; get_canvas lists the frames", "frame_not_found"]] as [string, string[], string, string][]) {
        const c = makeTestCtx({ canvas: doc, selected: sel, routes: okRoutes(frame) });
        await expect(run(c.ctx, fid)).rejects.toThrow(`${why}. Nothing was `);
        expect(await codeOf(run(c.ctx, fid))).toBe(code);
        expect(c.calls).toEqual([]);
      }
      setLocked(doc, [frame], true, LOCAL);
      const lk = makeTestCtx({ canvas: doc, selected: [frame], routes: okRoutes(frame) });
      await expect(run(lk.ctx, frame)).rejects.toThrow(`or the user selected: node ${frame} is locked. Nothing was `);
      expect(await codeOf(run(lk.ctx, frame))).toBe("locked");
      expect(lk.calls).toEqual([]);
    }

    // the failed read keeps its status, a peer read is never called an edit refusal, and a canvas-less run is told so
    const peer = makeSiteFrame(), hexId = `m_${"a".repeat(32)}`, sees = `the site of frame ${peer.frame} could not be read. Nothing was `;
    const why = async (ctx: any, frameId = peer.frame, tool: "read_site" | "change_site" = "read_site") => {
      const e = await (tool === "read_site" ? H.read_site(ctx, { frameId }) : H.change_site(ctx, { frameId, expectRev: 3, ops: OPS })).then(() => null, (x: unknown) => x);
      const f = failureOf(e), text = (e as Error).message, live = describeFailure(tool, f);
      expect(describeFailure(tool, markFailure(text, f))).toEqual(live);
      expect(live.reason).not.toContain(hexId);
      return [live.code, live.status, text];
    };
    const site = (answer: () => [number, unknown]) => ({ canvas: peer.doc, routes: { [`GET /makes/${MAKE}/site`]: answer } });
    const elsewhere = site(() => [200, siteState({ rev: 3, frameId: "elsewhere" })]);
    const seat = (o: Parameters<typeof makeTestCtx>[0]) => { const { ctx } = makeTestCtx(o); (ctx.config as { seat?: unknown }).seat = { loopId: "l", seat: 1, round: 1, lane: { x: 0, y: 0 } }; return ctx; };
    for (const as of [(o: Parameters<typeof makeTestCtx>[0]) => makeTestCtx({ ...o, outsideAgent: true }).ctx, seat]) {
      expect(await why(as(site(() => [404, { error: "x" }])))).toEqual(["not_found", 404, sees + "read."]);
      expect(await why(as(elsewhere))).toEqual(["stale_read", null, expect.stringContaining("do not match")]);
    }
    const mine = (answer: () => [number, unknown]) => makeTestCtx({ ...site(answer), selected: [peer.frame] }).ctx;
    expect(await why(mine(() => [503, { error: "x" }]), peer.frame, "change_site")).toEqual(["unavailable", 503, sees + "changed."]);
    expect(await why(mine(() => [200, { odd: 1 }]))).toEqual(["malformed_response", null, sees + "read."]);
    for (const o of [{ canvas: null }, { canvas: peer.doc, mode: "google" as const }]) expect(await why(makeTestCtx(o).ctx)).toEqual(["refused", null, expect.stringContaining("no canvas")]);
    for (const id of [hexId, `x ${hexId}`]) {
      const [code, , text] = await why(makeTestCtx({ canvas: peer.doc, tools: ["read_site"] }).ctx, id);
      expect([code, text]).toEqual(["frame_not_found", "that frame is not on this canvas. Nothing was read."]);
      expect(teach(String(text), [], true, true)).toBe(text);
    }
    const odd = createFrame(peer.doc, { makeType: "site", presetId: "site-desktop", x: 9000, y: 0 }, LOCAL), at = (tools: string[] | null, builds = 0) => { const { ctx } = makeTestCtx({ canvas: peer.doc, selected: [odd], tools }); ctx.budget.maker = { siteBuilds: builds }; return ctx; };
    expect((await why(at(null), odd))[2]).toContain("; build_site makes one.");
    for (const ctx of [at(["read_site"]), at(null, MAKER_RUN_CAPS.siteBuilds)]) expect(await why(ctx, odd)).toEqual(["not_built", null, `frame ${odd} has no site yet. Nothing was read.`]);
    (peer.doc.getMap("artboards").get(odd) as { set(k: string, v: unknown): void }).set("makeId", "broken");
    expect(await why(at(null), odd)).toEqual(["refused", null, expect.stringContaining("is broken")]);
    expect(await why(mine(() => { peer.doc.getMap("artboards").delete(peer.frame); return [503, { error: "x" }]; }))).toEqual(["unavailable", 503, "the site of that frame could not be read. Nothing was read."]);

    const dOther = createCanvasDoc(), otherOrigin = `agent:chat.c_${"1".repeat(32)}` as const;
    const fOther = createFrame(dOther, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, otherOrigin);
    setFrameMake(dOther, fOther, MAKE, otherOrigin);
    const rOther = makeTestCtx({ canvas: dOther, routes: okRoutes(fOther) });
    await expect(H.change_site(rOther.ctx, { frameId: fOther, expectRev: 3, ops: OPS })).rejects.toThrow(/not the unlocked own frame/);
    await expect(H.read_site(rOther.ctx, { frameId: fOther })).rejects.toThrow(/not the unlocked own frame/);
    expect(rOther.calls).toEqual([]);
    expect(parse(await H.change_site(makeTestCtx({ canvas: dOther, selected: [fOther], routes: okRoutes(fOther) }).ctx, { frameId: fOther, expectRev: 3, ops: OPS }))).toMatchObject({ makeId: MAKE });

    const { doc, frame } = makeSiteFrame();
    const exp = makeTestCtx({ canvas: doc, selected: [frame], routes: okRoutes(frame, read({ rev: 7 })) });
    expect(parse(await H.change_site(exp.ctx, { frameId: frame, expectRev: 4, ops: OPS }))).toMatchObject({ makeId: MAKE, rev: 5 });
    expect(exp.calls.find((c) => c.method === "POST")).toMatchObject({ path: `/makes/${MAKE}/site/change`, body: { expectRev: 4, ops: OPS } });

    const wrong = makeTestCtx({ canvas: doc, selected: [frame], routes: { ...okRoutes(frame), [`GET /makes/${MAKE}/site`]: () => [200, siteState({ rev: 3, frameId: "elsewhere" })] } });
    await expect(H.change_site(wrong.ctx, { frameId: frame, expectRev: 3, ops: OPS })).rejects.toThrow(/and its site do not match, or the link between them changed/);
    expect(wrong.calls.some((c) => c.method === "POST")).toBe(false);
    const rebind = makeTestCtx({ canvas: doc, selected: [frame], routes: okRoutes(frame), during: (c) => void (c.method === "GET" && setFrameMake(doc, frame, OTHER, LOCAL)) });
    await expect(H.change_site(rebind.ctx, { frameId: frame, expectRev: 3, ops: OPS })).rejects.toThrow(/Nothing was changed/);
    expect(rebind.calls.map((c) => c.method)).toEqual(["GET"]);

    const { doc: dBig, frame: fBig } = makeSiteFrame(), bigCtx = makeTestCtx({ canvas: dBig, selected: [fBig], routes: okRoutes(fBig) });
    const bigOps = Array.from({ length: 50 }, () => ({ op: "insert" as const, page: "index", html: "<p>" + "é".repeat(12_000) + "</p>", position: { at: "end" as const } }));
    expect(JSON.stringify({ expectRev: 3, ops: bigOps }).length).toBeLessThan(SITE_CHANGE_BODY_MAX);
    await expect(H.change_site(bigCtx.ctx, { frameId: fBig, expectRev: 3, ops: bigOps })).rejects.toThrow(/^the change is \d+ bytes; one change_site call takes at most 1048576 bytes \(1 MiB\)\. Nothing was changed\.$/);
    expect(bigCtx.calls.some((c) => c.method === "POST")).toBe(false);

    expect(MAKER_RUN_CAPS.siteEdits).toBe(20);
    let refuseOnce = true;
    const capCtx = makeTestCtx({ canvas: dBig, selected: [fBig], routes: { ...okRoutes(fBig), [`POST /makes/${MAKE}/site/change`]: (c) => (refuseOnce ? ((refuseOnce = false), [422, { error: 'operation 0: "text-6xl" is already present', opIndex: 0, code: "no_effect" }]) : [200, { state: siteState({ rev: c.body.expectRev + 1, frameId: fBig }), version: siteVersion(c.body.expectRev + 1) }]) } });
    await expect(H.change_site(capCtx.ctx, { frameId: fBig, expectRev: 3, ops: STYLE_OPS })).rejects.toThrow(/operation 0: "text-6xl" is already present \[code no_effect, operation 0\]/);
    for (let i = 1; i < MAKER_RUN_CAPS.siteEdits; i++) {
      if (i % 3 === 0) await H.edit_site(capCtx.ctx, { makeId: MAKE, rev: 3, edits: [{ page: "index", stashId: "s0001", text: "x" }] } as never);
      else if (i % 3 === 1) await H.rebuild_site_section(capCtx.ctx, { makeId: MAKE, rev: 3, key: "hero", html: "<h1>x</h1>" });
      else await H.change_site(capCtx.ctx, { frameId: fBig, expectRev: 3, ops: STYLE_OPS });
      await H.read_site(capCtx.ctx, { frameId: fBig });
    }
    const posts = capCtx.calls.filter((c) => c.path.endsWith("/site/change"));
    expect(posts[0]!.body).toEqual({ expectRev: 3, ops: STYLE_OPS });
    const before = capCtx.calls.length;
    await expect(H.change_site(capCtx.ctx, { frameId: fBig, expectRev: 3, ops: OPS })).rejects.toThrow(/siteEdits limit/);
    await expect(H.edit_site(capCtx.ctx, { makeId: MAKE, rev: 3, edits: [{ page: "index", stashId: "s0001", text: "x" }] } as never)).rejects.toThrow(/siteEdits limit/);
    expect(capCtx.calls).toHaveLength(before);
    parse(await H.read_site(capCtx.ctx, { frameId: fBig }));

    const refuse = (body: unknown) => ({ ...okRoutes(fBig), [`POST /makes/${MAKE}/site/change`]: (): [number, unknown] => [422, body] });
    const e1 = await H.change_site(makeTestCtx({ canvas: dBig, selected: [fBig], routes: refuse({ error: 'operation 0: "text-6xl" conflicts with "text-5xl"', code: "class_conflict", opIndex: 0 }) }).ctx, { frameId: fBig, expectRev: 3, ops: [STYLE_OPS[0]!] }).catch((x) => x);
    expect(e1).toMatchObject({ code: "class_conflict", opIndex: 0, message: 'operation 0: "text-6xl" conflicts with "text-5xl" [code class_conflict, operation 0]' });
    const e2 = await H.change_site(makeTestCtx({ canvas: dBig, selected: [fBig], routes: refuse({ error: "two sections one stored anchor", code: "structure", opIndex: null }) }).ctx, { frameId: fBig, expectRev: 3, ops: [STYLE_OPS[0]!] }).catch((x) => x);
    expect(e2).toMatchObject({ code: "structure", opIndex: null, message: "two sections one stored anchor [code structure]" });
  });

  it("scripted style loop feeds selection colours and font search into one change_site", async () => {
    const { doc, frame } = makeSiteFrame(), REF = "itm_ref";
    const routes: Record<string, RouteFn> = {
      ...okRoutes(frame),
      [`GET /items/${REF}`]: () => [200, { item: { id: REF, kind: "image", title: "Ocean board", colors: ["#0B1D2A", "#E8F1F2", "#F29E4C"] } }],
      "GET /items": (c: ApiCall) => new URLSearchParams(c.path.split("?")[1]).get("kind") === "font-family"
        ? [200, { items: [{ id: "font_grotesk", kind: "font-family", title: "Grotesk", colors: [] }], pageInfo: { total: 1, nextCursor: null } }]
        : [200, { items: [], pageInfo: { total: 0, nextCursor: null } }],
    };
    const { ctx, calls } = makeTestCtx({ canvas: doc, selected: [frame], itemIds: [REF], routes });
    const colors: string[] = parse(await T.get_selection(ctx, {} as never)).items.find((i: { id: string }) => i.id === REF).colors;
    const font: string = parse(await T.search_library(ctx, { q: "grotesk", kind: "font-family" } as never)).items[0].id;
    const r = parse(await H.read_site(ctx, { frameId: frame }), SITE_READ_MAX_BYTES);
    const hero = parse(await H.read_site(ctx, { frameId: frame, page: "index", section: "hero" }), SITE_READ_MAX_BYTES);
    const recolor = r.theme.colors.map((c: { rgb: string }, i: number) => ({ from: c.rgb, to: colors[i]! }));
    await H.change_site(ctx, { frameId: frame, expectRev: r.rev, ops: [{ op: "palette", recolor }, { op: "class", page: "index", stashId: hero.fragments[0].elements[0].stashId, remove: ["text-white"], add: [`text-[${colors[1]}]`] }, { op: "fonts", itemIds: [font] }] });
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.body.ops[0].recolor).toEqual([{ from: "#1C1410", to: "#0B1D2A" }, { from: "#F5EDE3", to: "#E8F1F2" }, { from: "#C2562B", to: "#F29E4C" }]);
    expect(post.body.ops[2]).toEqual({ op: "fonts", itemIds: ["font_grotesk"] });
    expect(ctx.budget.maker?.siteEdits).toBe(1);
  });
});

describe("cappedRead", () => {
  const els = (n: number, text: (i: number) => string) => Array.from({ length: n }, (_, i) => ({ stashId: `s${i.toString(36).padStart(4, "0")}`, tag: "p", text: text(i), href: null, alt: null }));
  const manyPages = Array.from({ length: 120 }, (_, i) => ({ path: `p${i}`, title: "T".repeat(80), sections: Array.from({ length: 8 }, (_, k) => ({ key: `k${i}x${k}`, name: "N".repeat(40) })) }));

  it("keeps small reads whole, preserves theme, prioritizes exact stashId, and cuts on UTF-8 bytes", () => {
    expect(parse(cappedRead(read()), SITE_READ_MAX_BYTES)).toEqual({ ...read(), truncated: false });
    const bigTheme: SiteRead["theme"] = {
      palette: Array(12).fill("#ABCDEF"), fonts: [],
      colors: Array.from({ length: 24 }, (_, i) => ({ rgb: `#0000${i.toString(16).padStart(2, "0").toUpperCase()}`, count: 1000 - i })),
      named: Array.from({ length: 6 }, (_, i) => ({ token: `text-stone-${i}00`, count: 3, places: [{ page: "index", section: null }] })),
    };
    expect(Buffer.byteLength(JSON.stringify(bigTheme))).toBeLessThanOrEqual(SITE_READ_THEME_MAX_BYTES);
    expect(parse(cappedRead(read({ pages: manyPages, theme: bigTheme })), SITE_READ_MAX_BYTES)).toMatchObject({ truncated: true, theme: bigTheme });

    const r = read({ pages: manyPages });
    const exact = parse(cappedRead(r, true), SITE_READ_MAX_BYTES);
    expect(exact).toMatchObject({ truncated: true, fragments: r.fragments });
    expect(exact.pages.length).toBeLessThan(manyPages.length);
    expect(parse(cappedRead(r), SITE_READ_MAX_BYTES).fragments).toEqual([]);

    for (const ch of ['"', "\\", "\n", "\u{1F600}", "é", "<"]) {
      const rc = read({ fragments: [{ page: "index", part: "section", key: "hero", name: "Hero", elements: els(30, () => ch.repeat(1200)) }] });
      const out = parse(cappedRead(rc), SITE_READ_MAX_BYTES);
      expect(out.truncated).toBe(true);
      expect(out.fragments[0].incomplete).toBe(true);
      expect(out.fragments[0].elements.length).toBeGreaterThan(0);
      out.fragments[0].elements.forEach((e: unknown, i: number) => expect(e).toEqual(rc.fragments[0]!.elements[i]));
    }

    const fragments = Array.from({ length: 20 }, (_, f) => ({ page: "index", part: "section" as const, key: `s${f}`, name: `S${f}`, elements: els(60, (i) => `Copy ${f}-${i} of the section`) }));
    const hi = parse(cappedRead(read({ fragments })), SITE_READ_MAX_BYTES);
    const shown = hi.fragments.reduce((n: number, f: { elements: unknown[] }) => n + f.elements.length, 0);
    expect(hi.note).toBe(`Cut at the ${SITE_READ_MAX_BYTES}-byte read limit: ${shown} of 1200 elements and ${hi.fragments.length} of 20 fragments shown. Before acting, read again narrowed to one page (and one section, @header or @footer, or one stashId); never guess an address you did not read.`);
    hi.fragments.slice(0, -1).forEach((f: { elements: unknown[]; incomplete?: boolean }) => { expect(f.elements).toHaveLength(60); expect(f.incomplete).toBeUndefined(); });

    const dup = { page: "index", part: "section" as const, key: null, name: null, elements: els(150, () => "x".repeat(60)) };
    const marks = parse(cappedRead(read({ fragments: [dup, dup, dup] })), SITE_READ_MAX_BYTES).fragments.map((f: { incomplete?: boolean }) => f.incomplete === true);
    expect(marks.filter(Boolean)).toHaveLength(1);
    expect(marks.at(-1)).toBe(true);
  });
});
