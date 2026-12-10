/**
 * S3b-3b done checks 17-19, agent side: read_site's stashId filter and theme, cappedRead's order and cap, lossless
 * forwarding of the four style ops, the tool text, and one scripted tool loop (selection colours and a font-family
 * search result into one change_site) against a stubbed loopback API and a real Y doc.
 */
import { LOCAL, createCanvasDoc, createFrame, setFrameMake } from "@stash/doc";
import { SITE_MAKER_TOOL_INPUTS, SITE_READ_MAX_BYTES, SITE_READ_THEME_MAX_BYTES, type SiteReadThemed as SiteRead } from "@stash/schema";
import { describe, expect, it } from "vitest";
import type { Doc } from "yjs";
import { readConfig } from "../src/config";
import { cappedRead, descriptions, handlers as H } from "../src/maker/site";
import { TOOL_HANDLERS as T, UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

const MAKE = "m_" + "d".repeat(32);
const NOW = "2026-12-09T00:00:00.000Z";
const page = { path: "index", title: "Home", file: "index.html" };
const version = (rev: number) => ({ rev, kind: "edit", createdAt: NOW, note: "Changed the site", pages: [page], bytes: 10, fromRev: null, warnings: [], source: null });
const state = (rev: number, frameId: string) => ({ makeId: MAKE, title: "Drop", canvasId: "main", frameId, rev, pages: [page], versions: [version(rev)], spec: null, lastExport: null });
const THEME: SiteRead["theme"] = {
  palette: [],
  fonts: [],
  colors: [{ rgb: "#1C1410", count: 9 }, { rgb: "#F5EDE3", count: 6 }, { rgb: "#C2562B", count: 2 }],
  named: [{ token: "text-white", count: 3, places: [{ page: "index", section: "@header" }, { page: "index", section: "hero" }] }],
};
const H1 = { stashId: "s0001", tag: "h1", text: "Hi", href: null, alt: null, classes: "font-serif text-5xl md:text-7xl" };
const read = (over: Partial<SiteRead> = {}): SiteRead => ({
  makeId: MAKE,
  rev: 3,
  title: "Drop",
  pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero" }] }],
  fragments: [{ page: "index", part: "section", key: "hero", name: "Hero", elements: [H1] }],
  theme: THEME,
  ...over,
});

type Call = { path: string; method: string; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
function makeCtx(opts: { canvas: Doc; selected?: string[]; itemIds?: string[]; routes: Record<string, (c: Call) => [number, unknown]> }) {
  const calls: Call[] = [];
  const ctx: ToolContext = {
    config: readConfig({
      STASH_API: "http://127.0.0.1:5346/api",
      STASH_SYNC: "ws://127.0.0.1:5347",
      STASH_AGENT_NAME: "chat",
      STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
      STASH_AGENT_RUN: "r_" + "c".repeat(32),
      STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: opts.selected ?? [], itemIds: opts.itemIds ?? [] }),
    }),
    canvas: opts.canvas,
    budget: { generations: 0, removals: 0 },
    async api(path, init) {
      const c: Call = { path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(c);
      const r = opts.routes[`${c.method} ${path.split("?")[0]}`];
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
  expect(Buffer.byteLength(t)).toBeLessThanOrEqual(SITE_READ_MAX_BYTES);
  return JSON.parse(t.slice(UNTRUSTED_PREFIX.length + 1));
};
function site() {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
  setFrameMake(doc, frame, MAKE, LOCAL);
  return { doc, frame };
}
const ok = (frame: string, r: SiteRead = read()) => ({
  [`GET /makes/${MAKE}/site`]: (c: Call): [number, unknown] => (c.path.includes("view=read") ? [200, r] : [200, state(r.rev, frame)]),
  [`POST /makes/${MAKE}/site/change`]: (c: Call): [number, unknown] => [200, { state: state(c.body.expectRev + 1, frame), version: version(c.body.expectRev + 1) }],
});
const STYLE_OPS = [
  { op: "class" as const, page: "index", stashId: "s0001", remove: ["text-5xl", "md:text-7xl"], add: ["text-6xl", "md:text-8xl"] },
  { op: "palette" as const, colors: ["#112233"], recolor: [{ from: "#1C1410", to: "#0B1D2A" }] },
  { op: "fonts" as const, itemIds: ["font_a", "font_b"] },
  { op: "media" as const, page: "index", stashId: "s0002", src: "stash:img_1#assets[0]" },
];

describe("read_site: the stashId filter and the theme", () => {
  it("schema: stashId is one id; the cross-field rules are checked by the handler", () => {
    const r = SITE_MAKER_TOOL_INPUTS.read_site;
    expect(r.safeParse({ frameId: "f", page: "index", stashId: "s0001" }).success).toBe(true);
    expect(r.safeParse({ frameId: "f", page: "index", stashId: "<h1>" }).success).toBe(false);
    expect(SITE_MAKER_TOOL_INPUTS.change_site.safeParse({ frameId: "f", expectRev: 3, ops: STYLE_OPS }).success).toBe(true);
  });

  it("refuses stashId or section without page, and section with stashId, before any request", async () => {
    const { doc, frame } = site();
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [frame], routes: ok(frame) });
    await expect(H.read_site(ctx, { frameId: frame, stashId: "s0001" })).rejects.toThrow(/^a stashId filter needs its page: pass page as well$/);
    await expect(H.read_site(ctx, { frameId: frame, section: "hero" })).rejects.toThrow(/^a section filter needs its page: pass page as well$/);
    await expect(H.read_site(ctx, { frameId: frame, page: "index", section: "hero", stashId: "s0001" })).rejects.toThrow(/^narrow a read with section or stashId, not both$/);
    expect(calls).toEqual([]);
  });

  it("sends the stashId filter, spends no unit and returns the record with the theme", async () => {
    const { doc, frame } = site();
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [frame], routes: ok(frame) });
    const out = parse(await H.read_site(ctx, { frameId: frame, page: "index", stashId: "s0001" }));
    expect(calls.at(-1)!.path).toBe(`/makes/${MAKE}/site?view=read&page=index&stashId=s0001`);
    expect(ctx.budget.maker?.siteEdits ?? 0).toBe(0);
    expect(out.fragments[0].elements).toEqual([H1]);
    expect(out.theme).toEqual(THEME);
  });

  it("a read answer without the theme record is not passed on", async () => {
    const { doc, frame } = site();
    const { theme: _theme, ...bare } = read();
    const { ctx } = makeCtx({ canvas: doc, selected: [frame], routes: ok(frame, bare as SiteRead) });
    await expect(H.read_site(ctx, { frameId: frame })).rejects.toThrow(/^the site of frame .* could not be read\. Nothing was read\.$/);
  });
});

describe("cappedRead with the theme", () => {
  const pages = Array.from({ length: 120 }, (_, i) => ({ path: `p${i}`, title: "T".repeat(80), sections: Array.from({ length: 8 }, (_, k) => ({ key: `k${i}x${k}`, name: "N".repeat(40) })) }));

  it("always carries the theme, inside the cap", () => {
    const big: SiteRead["theme"] = {
      palette: Array(12).fill("#ABCDEF"),
      fonts: [],
      colors: Array.from({ length: 24 }, (_, i) => ({ rgb: `#0000${i.toString(16).padStart(2, "0").toUpperCase()}`, count: 1000 - i })),
      named: Array.from({ length: 6 }, (_, i) => ({ token: `text-stone-${i}00`, count: 3, places: [{ page: "index", section: null }] })),
    };
    expect(Buffer.byteLength(JSON.stringify(big))).toBeLessThanOrEqual(SITE_READ_THEME_MAX_BYTES);
    const out = parse(cappedRead(read({ pages, theme: big })));
    expect(out.truncated).toBe(true);
    expect(out.theme).toEqual(big);
    expect(parse(cappedRead(read()))).toEqual({ ...read(), truncated: false });
  });

  it("a stashId read keeps its exact record ahead of the page summaries; other reads keep pages first", () => {
    const r = read({ pages });
    const exact = parse(cappedRead(r, true));
    expect(exact.truncated).toBe(true);
    expect(exact.fragments).toEqual(r.fragments);
    expect(exact.pages.length).toBeLessThan(pages.length);
    const plain = parse(cappedRead(r));
    expect(plain.fragments).toEqual([]);
  });
});

describe("change_site style ops", () => {
  it("forwards class, palette, fonts and media ops losslessly and spends one unit per call, refused or not", async () => {
    const { doc, frame } = site();
    let refuse = true;
    const routes = { ...ok(frame), [`POST /makes/${MAKE}/site/change`]: (c: Call): [number, unknown] => (refuse ? ((refuse = false), [422, { error: 'operation 0: "text-6xl" is already present', opIndex: 0, code: "no_effect" }]) : [200, { state: state(4, frame), version: version(4) }]) };
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [frame], routes });
    await expect(H.change_site(ctx, { frameId: frame, expectRev: 3, ops: STYLE_OPS })).rejects.toThrow(/operation 0: "text-6xl" is already present/);
    expect(ctx.budget.maker?.siteEdits).toBe(1);
    await H.change_site(ctx, { frameId: frame, expectRev: 3, ops: STYLE_OPS });
    expect(ctx.budget.maker?.siteEdits).toBe(2);
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.map((p) => p.body)).toEqual([{ expectRev: 3, ops: STYLE_OPS }, { expectRev: 3, ops: STYLE_OPS }]);
  });

  it("done check 19: a scripted loop takes the selection's colours and a font-family search result into one change_site", async () => {
    const { doc, frame } = site();
    const REF = "itm_ref";
    const routes = {
      ...ok(frame),
      [`GET /items/${REF}`]: (): [number, unknown] => [200, { item: { id: REF, kind: "image", title: "Ocean board", colors: ["#0B1D2A", "#E8F1F2", "#F29E4C"] } }],
      [`GET /items`]: (c: Call): [number, unknown] =>
        new URLSearchParams(c.path.split("?")[1]).get("kind") === "font-family"
          ? [200, { items: [{ id: "font_grotesk", kind: "font-family", title: "Grotesk", colors: [] }], pageInfo: { total: 1, nextCursor: null } }]
          : [200, { items: [], pageInfo: { total: 0, nextCursor: null } }],
    };
    const { ctx, calls } = makeCtx({ canvas: doc, selected: [frame], itemIds: [REF], routes });
    // 1. The reference colours from get_selection items[].colors.
    const sel = JSON.parse(String(await T.get_selection(ctx, {} as never)).slice(UNTRUSTED_PREFIX.length + 1));
    const colors: string[] = sel.items.find((i: { id: string }) => i.id === REF).colors;
    // 2. The font from search_library, kind font-family.
    const found = JSON.parse(String(await T.search_library(ctx, { q: "grotesk", kind: "font-family" } as never)).slice(UNTRUSTED_PREFIX.length + 1));
    const font: string = found.items[0].id;
    // 3. The site's colours and named tokens from read_site's theme.
    const r = parse(await H.read_site(ctx, { frameId: frame }));
    const hero = parse(await H.read_site(ctx, { frameId: frame, page: "index", section: "hero" }));
    // 4. One change_site: every theme colour mapped (no identity), the named token replaced, the font set.
    const recolor = r.theme.colors.map((c: { rgb: string }, i: number) => ({ from: c.rgb, to: colors[i]! }));
    const ops = [
      { op: "palette" as const, recolor },
      { op: "class" as const, page: "index", stashId: hero.fragments[0].elements[0].stashId, remove: ["text-white"], add: [`text-[${colors[1]}]`] },
      { op: "fonts" as const, itemIds: [font] },
    ];
    await H.change_site(ctx, { frameId: frame, expectRev: r.rev, ops });
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.body.ops[0].recolor).toEqual([
      { from: "#1C1410", to: "#0B1D2A" },
      { from: "#F5EDE3", to: "#E8F1F2" },
      { from: "#C2562B", to: "#F29E4C" },
    ]);
    expect(post.body.ops[0].recolor.every((m: { from: string; to: string }) => m.from !== m.to)).toBe(true);
    expect(post.body.ops[2]).toEqual({ op: "fonts", itemIds: ["font_grotesk"] });
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(ctx.budget.maker?.siteEdits).toBe(1);
  });
});

describe("done check 19: the tool text", () => {
  it("change_site names the four style ops, their fields and every refusal with what to do", () => {
    const d = descriptions.change_site;
    for (const s of ['{op:\\"class\\",page,stashId,add?,remove?}', '{op:\\"palette\\",colors?,recolor?}', '{op:\\"fonts\\",itemIds}', '{op:\\"media\\",page,stashId,src}'])
      expect(d).toContain(s.replace(/\\"/g, '"'));
    for (const re of [
      /instead of a rebuild or section rewrite/,
      /needs_rebuild: .*tell the user a rebuild from that description is needed \(it drops hand edits\); never rebuild for a targeted change/,
      /Errors with a code end with \[code <code>, operation <n>\].*has no operation/,
      /an unchanged palette list with no effective recolor/,
      /no_effect: .*drops a pN or font slot a class still uses: remove or replace that class in the same batch/,
      /class_conflict: a token sets the same property at the same variant as one already there \(text-6xl beside text-5xl; p-4 with px-6, or text-5xl with md:text-7xl, is fine\): remove the competing class in the same op/,
      /recolor that would leave two equal classes on one element .* is refused too/,
      /bad_value: class: .*media or fonts: use a valid image or font-family item this run may use, not a section rewrite; recolor: .*\(unverified or not\): leave it out; tell the user it stays and a full change is incomplete/,
      /too many class changes: tell the user\. Never rebuild or silently change part\./,
      /collision: a second palette or fonts op in one call, or a second class or media op on one element \(repeated text\/attr ops: last wins\)/,
      /never a URL/,
      /swaps the source of one existing <img>.*to add an image or change the layout around it, replace its section with a section op/,
      /later remove_element deletes is still checked and can refuse/,
      /one edit unit per call, refused or not; read_site is free/,
    ])
      expect(d).toMatch(re);
  });

  it("read_site names the stashId filter, the detail read, the clip mark, media and the theme record", () => {
    const d = descriptions.read_site;
    for (const re of [
      /never section or stashId without page \(refused: pass page as well\)/,
      /classesClipped:true and clipped:true .*the same in every detail read: a re-read shows no more, so report that limit/,
      /sectionsOmitted/,
      /unverified:true marks known-unsafe colours \(best effort\): never map them/,
      /media \(its stash:<itemId>#<part> reference, null/,
      /Page and whole-site reads have no classes/,
      /theme: palette .*fonts .*colors .*named .*theme\.truncated:true/,
      /wrapper or ambiguous id is refused/,
    ])
      expect(d).toMatch(re);
  });
});

describe("review W6: the tool error carries the refusal code and op index", () => {
  it("an indexed refusal ends with its code and operation; one without an index ends with its code only", async () => {
    const { doc, frame } = site();
    const refuse = (body: unknown) => ({ ...ok(frame), [`POST /makes/${MAKE}/site/change`]: (): [number, unknown] => [422, body] });
    const indexed = makeCtx({ canvas: doc, selected: [frame], routes: refuse({ error: 'operation 0: "text-6xl" conflicts with "text-5xl"', code: "class_conflict", opIndex: 0 }) });
    const e = await H.change_site(indexed.ctx, { frameId: frame, expectRev: 3, ops: [STYLE_OPS[0]!] }).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: "class_conflict", opIndex: 0, message: 'operation 0: "text-6xl" conflicts with "text-5xl" [code class_conflict, operation 0]' });
    const plain = makeCtx({ canvas: doc, selected: [frame], routes: refuse({ error: "the change would give two sections one stored anchor", code: "structure", opIndex: null }) });
    const p = await H.change_site(plain.ctx, { frameId: frame, expectRev: 3, ops: [STYLE_OPS[0]!] }).catch((x: unknown) => x);
    expect(p).toMatchObject({ code: "structure", opIndex: null, message: "the change would give two sections one stored anchor [code structure]" });
  });
});

describe("review W1: the tool checks the theme's 2 KB limit on its own", () => {
  it("a read whose theme is over 2,048 bytes is refused, not passed on", async () => {
    const { doc, frame } = site();
    const big = { ...THEME, fonts: [0, 1, 2].map((i) => ({ itemId: String.fromCodePoint(0x4e00 + i).repeat(200), role: (["display", "body", "extra"] as const)[i]! })) };
    expect(Buffer.byteLength(JSON.stringify(big))).toBeGreaterThan(SITE_READ_THEME_MAX_BYTES);
    const { ctx } = makeCtx({ canvas: doc, selected: [frame], routes: ok(frame, read({ theme: big })) });
    await expect(H.read_site(ctx, { frameId: frame })).rejects.toThrow(/could not be read\. Nothing was read\./);
  });
});
