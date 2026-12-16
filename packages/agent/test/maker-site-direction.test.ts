/**
 * S4a-2 checks 16 to 19 and the change_site part of 21 (decision 8): build_site's direction accounts for every selected
 * reference, is refused before any side effect, is echoed, and the final theme is checked for a copied palette.
 * Stubbed loopback API and a real Y doc; spends nothing.
 */
import { LOCAL, createCanvasDoc, createFrame, listFrames, setFrameMake } from "@stash/doc";
import { describe, expect, it } from "vitest";
import type { Doc } from "yjs";
import { readConfig } from "../src/config";
import { handlers as H } from "../src/maker/site";
import { UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

const MAKE = "m_" + "d".repeat(32);
const NOW = "2026-12-10T00:00:00.000Z";
const A = ["#FF6F59", "#254441", "#F2E8CF"];
const B = ["#C6F432", "#111111", "#F5F5F5"];
const ITEMS: Record<string, { kind: string; colors?: string[] }> = {
  it_a: { kind: "image", colors: A },
  it_b: { kind: "image", colors: B },
  it_f: { kind: "font-family" },
  it_m: { kind: "motion" },
  it_p: { kind: "palette", colors: A },
};
for (let i = 0; i < 22; i++) ITEMS[`it_${i}`] = { kind: "image", colors: [] };

const base = {
  STASH_API: "http://127.0.0.1:5346/api",
  STASH_SYNC: "ws://127.0.0.1:5347",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
};
const page = { path: "index", title: "Home", file: "index.html" };
const version = (rev: number, kind = "build") => ({ rev, kind, createdAt: NOW, note: "Built 1 page", pages: [page], bytes: 10, fromRev: null, warnings: [], source: "spec" });
const state = (rev: number, frameId = "f") => ({ makeId: MAKE, title: "Drop", canvasId: "main", frameId, rev, pages: [page], versions: [version(rev)], spec: null, lastExport: null });
const make = (frameId: string) => ({ id: MAKE, canvasId: "main", frameId, makeType: "site", title: "Drop", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: NOW, updatedAt: NOW });
const readView = (colors: string[], palette: string[] = [], over: { rev?: number; makeId?: string; truncated?: boolean; translucent?: string[]; translucentPalette?: number[] } = {}) => ({
  makeId: over.makeId ?? MAKE,
  rev: over.rev ?? 1,
  title: "Drop",
  pages: [{ path: "index", title: "Home", sections: [] }],
  fragments: [],
  theme: {
    palette,
    fonts: [],
    colors: colors.map((rgb) => ({ rgb, count: 1, ...(over.translucent?.includes(rgb) ? { translucent: true } : {}) })),
    named: [],
    ...(over.translucentPalette ? { translucentPalette: over.translucentPalette } : {}),
    ...(over.truncated ? { truncated: true } : {}),
  },
});

type Call = { path: string; method: string; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Route = (c: Call) => [number, unknown];
type ItemAnswer = (id: string) => [number, unknown] | "network" | undefined;
function makeCtx(opts: { itemIds: string[]; canvas?: Doc; selected?: string[]; theme?: { colors: string[]; palette?: string[] }; routes?: Record<string, Route>; items?: ItemAnswer }) {
  const calls: Call[] = [];
  const routes: Record<string, Route> = {
    "POST /makes": (c) => [201, { make: make(c.body.frameId) }],
    [`POST /makes/${MAKE}/site/build`]: () => [200, { state: state(1), version: version(1) }],
    [`GET /makes/${MAKE}/site`]: () => [200, readView(opts.theme?.colors ?? [], opts.theme?.palette)],
    ...opts.routes,
  };
  const ctx: ToolContext = {
    config: readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: opts.selected ?? [], itemIds: opts.itemIds }) }),
    canvas: opts.canvas ?? createCanvasDoc(),
    budget: { generations: 0, removals: 0 },
    async api(path, init) {
      const c: Call = { path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(c);
      const item = /^\/items\/([^/?]+)$/.exec(path);
      if (item && c.method === "GET") {
        const over = opts.items?.(decodeURIComponent(item[1]!));
        if (over === "network") throw new TypeError("fetch failed");
        if (over) return json(...over);
        const it = ITEMS[decodeURIComponent(item[1]!)];
        return it ? json(200, { item: { id: item[1], ...it } }) : json(404, { error: "not found" });
      }
      const r = routes[`${c.method} ${path.split("?")[0]}`];
      return r ? json(...r(c)) : json(404, { error: "not found" });
    },
  };
  return { ctx, calls };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const parse = (s: unknown) => {
  expect(String(s).startsWith(UNTRUSTED_PREFIX)).toBe(true);
  return JSON.parse(String(s).slice(UNTRUSTED_PREFIX.length + 1));
};
const sections = (keys: string[]) => keys.map((key) => ({ key, name: key, html: `<section class="p-8"><h2>${key}</h2></section>` }));
const pagesOf = (keys = ["hero", "work", "contact"]) => [{ path: "index", title: "Home", sections: sections(keys) }];
const SECTIONS = [
  { key: "hero", pattern: "split hero" },
  { key: "work", pattern: "masonry grid" },
  { key: "contact", pattern: "centred card" },
];
const dir = (over: object = {}) => ({
  refs: [
    { itemId: "it_a", takes: ["palette", "mood"] },
    { itemId: "it_b", skip: "its layout fights the brief" },
  ],
  palette: { source: "derived", from: "it_a" },
  typePair: { display: "Fraunces", body: "Inter" },
  spacing: "regular",
  sections: SECTIONS,
  ...over,
});
const input = (direction?: object, extra: object = {}) => ({ title: "Drop", pages: pagesOf(), ...(direction ? { direction } : {}), ...extra }) as never;
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");

/** A refused build: the error matches, and nothing was spent, made or posted. */
async function refused(ctx: ToolContext, calls: Call[], doc: Doc, arg: never, why: RegExp) {
  const frames = listFrames(doc).length;
  await expect(H.build_site(ctx, arg)).rejects.toThrow(why);
  expect(ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
  expect(ctx.budget.maker?.nodes ?? 0).toBe(0);
  expect(listFrames(doc)).toHaveLength(frames);
  // No make row, no draft, no build: only the item lookups ran.
  expect(writes(calls)).toEqual([]);
  expect(calls.every((c) => c.path.startsWith("/items/"))).toBe(true);
}

describe("S4a-2 check 16: coverage", () => {
  const ctx4 = () => {
    const doc = createCanvasDoc();
    return { doc, ...makeCtx({ canvas: doc, itemIds: ["it_a", "it_b", "it_f", "it_m"] }) };
  };

  it("no direction with references selected: refused, nothing spent or made", async () => {
    const { doc, ctx, calls } = ctx4();
    await refused(ctx, calls, doc, input(), /direction is required: the selection holds the references it_a, it_b/);
  });

  it("a direction naming A only: refused, and the refusal names B", async () => {
    const { doc, ctx, calls } = ctx4();
    await refused(ctx, calls, doc, input(dir({ refs: [{ itemId: "it_a", takes: ["palette"] }] })), /direction\.refs leaves out the selected references it_b/);
  });

  it("A and B (B skipped) pass; the font and motion items are never required", async () => {
    const { ctx } = ctx4();
    const out = parse(await H.build_site(ctx, input(dir())));
    expect(out.rev).toBe(1);
    expect(ctx.budget.maker?.siteBuilds).toBe(1);
  });

  it("an id outside the selection is refused", async () => {
    const { doc, ctx, calls } = ctx4();
    const refs = [...dir().refs, { itemId: "it_x", takes: ["mood"] }];
    await refused(ctx, calls, doc, input(dir({ refs })), /direction\.refs names it_x, not in the selection/);
  });

  it("22 context items: all 22 after dedupe count (no 20-item cut)", async () => {
    const ids = ["it_0", "it_0", ...Array.from({ length: 22 }, (_, i) => `it_${i}`)];
    const all22 = Array.from({ length: 22 }, (_, i) => `it_${i}`);
    const doc = createCanvasDoc();
    const pass = makeCtx({ canvas: doc, itemIds: ids });
    const refs = all22.map((itemId) => ({ itemId, takes: ["mood"] }));
    parse(await H.build_site(pass.ctx, input(dir({ refs, palette: { source: "default" } }))));
    expect(pass.calls.filter((c) => c.path.startsWith("/items/")).map((c) => c.path)).toEqual(all22.map((id) => `/items/${id}`));
    // Passing only the first 20 leaves out it_20 and it_21; it_20 is selected, never reported as outside.
    const partial = makeCtx({ canvas: doc, itemIds: ids });
    await refused(partial.ctx, partial.calls, doc, input(dir({ refs: refs.slice(0, 20), palette: { source: "default" } })), /direction\.refs leaves out the selected references it_20, it_21/);
  });

  it("a refusal into a selected frame and from a start card spends nothing and makes no draft", async () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
    const sel = makeCtx({ canvas: doc, itemIds: ["it_a"], selected: [frame] });
    await refused(sel.ctx, sel.calls, doc, input(undefined, { frameId: frame }), /direction is required/);
    const start = makeCtx({ canvas: doc, itemIds: ["it_a"], selected: [frame] });
    start.ctx.config.context.siteStart = { frameId: frame, makeId: null };
    await refused(start.ctx, start.calls, doc, input(), /direction is required/);
  });
});

describe("S4a-2 check 17: direction rules", () => {
  it("all refs skipped passes with the warning", async () => {
    const { ctx } = makeCtx({ itemIds: ["it_a", "it_b"] });
    const refs = [
      { itemId: "it_a", skip: "too busy" },
      { itemId: "it_b", skip: "wrong mood" },
    ];
    const out = parse(await H.build_site(ctx, input(dir({ refs, palette: { source: "default" } }))));
    expect(out.warnings).toContain("every selected reference was skipped: too busy; wrong mood");
  });

  it("two refs taking palette are refused", async () => {
    const doc = createCanvasDoc();
    const { ctx, calls } = makeCtx({ canvas: doc, itemIds: ["it_a", "it_b"] });
    const refs = [
      { itemId: "it_a", takes: ["palette"] },
      { itemId: "it_b", takes: ["palette", "type"] },
    ];
    await refused(ctx, calls, doc, input(dir({ refs })), /direction\.refs: at most one ref takes palette \(it_a, it_b\)/);
  });

  it("palette.from missing for derived (or exact), or naming a ref that does not take palette, is refused", async () => {
    const doc = createCanvasDoc();
    for (const [palette, why] of [
      [{ source: "derived" }, /direction\.palette\.from is required for source "derived"/],
      [{ source: "exact" }, /direction\.palette\.from is required for source "exact"/],
      [{ source: "derived", from: "it_b" }, /direction\.palette\.from \(it_b\) must name the ref whose takes holds palette/],
    ] as const) {
      const { ctx, calls } = makeCtx({ canvas: doc, itemIds: ["it_a", "it_b"] });
      await refused(ctx, calls, doc, input(dir({ palette })), why);
    }
  });

  it("sections with a missing or extra key are refused", async () => {
    const doc = createCanvasDoc();
    for (const [s, why] of [
      [SECTIONS.slice(0, 2), /direction\.sections must name every section key once; missing contact/],
      [[...SECTIONS, { key: "faq", pattern: "accordion" }], /direction\.sections must name every section key once; not a section: faq/],
      [[...SECTIONS, SECTIONS[0]], /direction\.sections must name every section key once; twice: hero/],
    ] as const) {
      const { ctx, calls } = makeCtx({ canvas: doc, itemIds: ["it_a", "it_b"] });
      await refused(ctx, calls, doc, input(dir({ sections: s })), why);
    }
  });

  it("four sections with two distinct patterns are refused; with three they pass", async () => {
    const doc = createCanvasDoc();
    const keys = ["hero", "work", "about", "contact"];
    const two = keys.map((key, i) => ({ key, pattern: i % 2 ? "Grid " : "grid-less split" }));
    const twoCase = keys.map((key, i) => ({ key, pattern: i % 2 ? "Split" : " split" }));
    const three = keys.map((key, i) => ({ key, pattern: ["split", "grid", "card", "grid"][i]! }));
    const bad = makeCtx({ canvas: doc, itemIds: ["it_a", "it_b"] });
    await refused(bad.ctx, bad.calls, doc, { title: "Drop", pages: pagesOf(keys), direction: dir({ sections: two }) } as never, /use at least 3 different patterns \(2 now\)/);
    const same = makeCtx({ canvas: doc, itemIds: ["it_a", "it_b"] });
    await refused(same.ctx, same.calls, doc, { title: "Drop", pages: pagesOf(keys), direction: dir({ sections: twoCase }) } as never, /use at least 3 different patterns \(1 now\)/);
    const good = makeCtx({ canvas: doc, itemIds: ["it_a", "it_b"] });
    expect(parse(await H.build_site(good.ctx, { title: "Drop", pages: pagesOf(keys), direction: dir({ sections: three }) } as never)).rev).toBe(1);
    // Two sections need only two patterns.
    const small = makeCtx({ canvas: doc, itemIds: ["it_a", "it_b"] });
    expect(parse(await H.build_site(small.ctx, { title: "Drop", pages: pagesOf(["hero", "work"]), direction: dir({ sections: SECTIONS.slice(0, 2) }) } as never)).rev).toBe(1);
  });

  it("a section without a key is refused when a direction is given", async () => {
    const doc = createCanvasDoc();
    const { ctx, calls } = makeCtx({ canvas: doc, itemIds: ["it_a", "it_b"] });
    const pages = [{ path: "index", title: "Home", sections: [{ name: "Hero", html: "<p>x</p>" }] }];
    await refused(ctx, calls, doc, { title: "Drop", pages, direction: dir() } as never, /direction\.sections: give every section a key/);
  });
});

describe("S4a-2 check 18: echo and plan palette", () => {
  it("the result echoes the accepted direction", async () => {
    const { ctx } = makeCtx({ itemIds: ["it_a", "it_b"] });
    const d = dir();
    expect(parse(await H.build_site(ctx, input(d))).direction).toEqual(d);
  });

  it("a planner build with an explicit palette and source given keeps the colours exactly and gets no copy warning", async () => {
    // The plan's palette is A's exact colours; A is selected and its colours reach the final theme.
    const { ctx, calls } = makeCtx({ itemIds: ["it_a", "it_b"], theme: { colors: A, palette: A } });
    const refs = [
      { itemId: "it_a", takes: ["layout"] },
      { itemId: "it_b", takes: ["mood"] },
    ];
    const out = parse(await H.build_site(ctx, input(dir({ refs, palette: { source: "given" } }), { palette: A })));
    expect(calls.find((c) => c.path.endsWith("/site/build"))!.body.spec.palette).toEqual(A);
    expect(out.warnings).toEqual([]);
    expect(calls.some((c) => c.path.includes("view=read"))).toBe(false);
    // The same theme with source "derived" does warn: the given case is what keeps it quiet.
    const derived = makeCtx({ itemIds: ["it_a", "it_b"], theme: { colors: A, palette: A } });
    const w = parse(await H.build_site(derived.ctx, input(dir(), { palette: A }))).warnings;
    expect(w).toEqual(["palette closely matches reference it_a (#ff6f59, #254441, #f2e8cf); derive it unless the person asked for the exact colours"]);
  });

  it("source exact gives no copy warning; a palette-kind reference gives none", async () => {
    const exact = makeCtx({ itemIds: ["it_a"], theme: { colors: A } });
    const d = dir({ refs: [{ itemId: "it_a", takes: ["palette"] }], palette: { source: "exact", from: "it_a" } });
    expect(parse(await H.build_site(exact.ctx, input(d))).warnings).toEqual([]);
    const kit = makeCtx({ itemIds: ["it_p"], theme: { colors: A } });
    const k = dir({ refs: [{ itemId: "it_p", takes: ["palette"] }], palette: { source: "derived", from: "it_p" } });
    expect(parse(await H.build_site(kit.ctx, input(k))).warnings).toEqual([]);
    expect(kit.calls.some((c) => c.path.includes("view=read"))).toBe(false);
  });

  it("the comparison uses the final emitted theme: an input colour the build dropped does not count", async () => {
    // A's colours are in the input palette, but the read theme (what the build emitted) holds derived colours only.
    const { ctx } = makeCtx({ itemIds: ["it_a", "it_b"], theme: { colors: ["#E0604F", "#2F5A56"], palette: ["#E0604F"] } });
    expect(parse(await H.build_site(ctx, input(dir(), { palette: A }))).warnings).toEqual([]);
  });
});

describe("S4a-2 check 19: no references", () => {
  it("with no item selected, build_site without direction works as today and asks nothing more", async () => {
    const { ctx, calls } = makeCtx({ itemIds: [] });
    const out = parse(await H.build_site(ctx, input()));
    expect(out.rev).toBe(1);
    expect(out.direction).toBeUndefined();
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /makes", `POST /makes/${MAKE}/site/build`]);
  });

  it("only font and motion items selected: no direction needed", async () => {
    const { ctx } = makeCtx({ itemIds: ["it_f", "it_m"] });
    expect(parse(await H.build_site(ctx, input())).rev).toBe(1);
  });
});

describe("S4a-2 check 21: change_site palette ops", () => {
  function bound(itemIds: string[], colors: string[], items?: ItemAnswer, read?: Route) {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
    setFrameMake(doc, frame, MAKE, LOCAL);
    const routes: Record<string, Route> = {
      [`GET /makes/${MAKE}/site`]: (c) => (c.path.includes("view=read") ? (read ?? (() => [200, readView(colors, [], { rev: 4 })]))(c) : [200, state(3, frame)]),
      [`POST /makes/${MAKE}/site/change`]: (c) => [200, { state: state(c.body.expectRev + 1, frame), version: version(c.body.expectRev + 1, "edit") }],
    };
    return { frame, ...makeCtx({ canvas: doc, itemIds, selected: [frame], routes, items }) };
  }
  const recolor = (to: string[]) => [{ op: "palette" as const, recolor: to.map((t, i) => ({ from: ["#111111", "#222222", "#333333"][i]!, to: t })) }];

  it("a recolor to A's exact chromatic colours with A selected writes the rev and returns the warning", async () => {
    const { frame, ctx, calls } = bound(["it_a"], A);
    const out = parse(await H.change_site(ctx, { frameId: frame, expectRev: 3, ops: recolor(A) } as never));
    expect(out.rev).toBe(4);
    expect(calls.filter((c) => c.path.endsWith("/site/change"))).toHaveLength(1);
    expect(out.warnings).toEqual(["palette closely matches reference it_a (#ff6f59, #254441, #f2e8cf); derive it unless the person asked for the exact colours"]);
  });

  it("derived colours return no warning", async () => {
    const derived = ["#E0604F", "#2F5A56", "#E6DCC0"];
    const { frame, ctx } = bound(["it_a"], derived);
    const out = parse(await H.change_site(ctx, { frameId: frame, expectRev: 3, ops: recolor(derived) } as never));
    expect(out.rev).toBe(4);
    expect(out.warnings).toEqual([]);
  });

  it("an op that is not a palette op runs no copy check", async () => {
    const { frame, ctx, calls } = bound(["it_a"], A);
    parse(await H.change_site(ctx, { frameId: frame, expectRev: 3, ops: [{ op: "remove_section", key: "hero" }] } as never));
    expect(calls.some((c) => c.path.startsWith("/items/") || c.path.includes("view=read"))).toBe(false);
  });

  it("fix W1: after the write, an item that cannot be read gives 'palette copy check skipped' and the rev stands", async () => {
    const { frame, ctx } = bound(["it_a"], A, (id) => (id === "it_a" ? [503, { error: "busy" }] : undefined));
    const out = parse(await H.change_site(ctx, { frameId: frame, expectRev: 3, ops: recolor(A) } as never));
    expect(out.rev).toBe(4);
    expect(out.warnings).toEqual([expect.stringMatching(/^palette copy check skipped: /)]);
  });

  it("fix W3: a read that reports another rev gives 'palette copy check skipped: the site changed'", async () => {
    const { frame, ctx } = bound(["it_a"], A, undefined, () => [200, readView(A, [], { rev: 5 })]);
    const out = parse(await H.change_site(ctx, { frameId: frame, expectRev: 3, ops: recolor(A) } as never));
    expect(out.rev).toBe(4);
    expect(out.warnings).toEqual(["palette copy check skipped: the site changed"]);
  });
});

describe("S4a-2 fix W1: a selected item whose kind cannot be resolved", () => {
  it("a 404 keeps today's rule: the item is not required", async () => {
    const { ctx } = makeCtx({ itemIds: ["it_a", "it_gone"], items: (id) => (id === "it_gone" ? [404, { error: "not found" }] : undefined) });
    const out = parse(await H.build_site(ctx, input(dir({ refs: [{ itemId: "it_a", takes: ["palette"] }] }))));
    expect(out.rev).toBe(1);
  });

  it.each([
    ["503", (() => [503, { error: "busy" }]) as ItemAnswer],
    ["a network failure", (() => "network") as ItemAnswer],
    ["a malformed 200", (() => [200, { nope: true }]) as ItemAnswer],
    ["a 200 whose kind is outside the item kinds", (() => [200, { item: { kind: "", colors: A } }]) as ItemAnswer],
  ])("%s refuses before any spend with a named, retryable error", async (_name, answer) => {
    const doc = createCanvasDoc();
    const { ctx, calls } = makeCtx({ itemIds: ["it_a"], canvas: doc, items: (id) => (id === "it_a" ? answer(id) : undefined) });
    await refused(ctx, calls, doc, input(), /could not read selected item it_a.*try again.*Nothing was built\./);
  });
});

describe("S4a-2 fix W2: all-skipped and palette.from against the visual references", () => {
  it("the only visual reference skipped, a font entry taking type: the warning still comes", async () => {
    const { ctx } = makeCtx({ itemIds: ["it_a", "it_f"] });
    const refs = [
      { itemId: "it_a", skip: "wrong mood" },
      { itemId: "it_f", takes: ["type"] },
    ];
    const out = parse(await H.build_site(ctx, input(dir({ refs, palette: { source: "default" } }))));
    expect(out.warnings).toContain("every selected reference was skipped: wrong mood");
  });

  it.each(["given", "default"])("a palette.from on source %s that names no ref taking palette is refused", async (source) => {
    const doc = createCanvasDoc();
    const { ctx, calls } = makeCtx({ itemIds: ["it_a", "it_b"], canvas: doc });
    await refused(ctx, calls, doc, input(dir({ palette: { source, from: "not-selected" } })), /palette\.from \(not-selected\) must name the ref whose takes holds palette/);
  });

  it("a palette.from on source given that names the palette ref passes", async () => {
    const { ctx } = makeCtx({ itemIds: ["it_a", "it_b"] });
    expect(parse(await H.build_site(ctx, input(dir({ palette: { source: "given", from: "it_a" } }), { palette: A }))).rev).toBe(1);
  });
});

describe("S4a-2 fix W3 and B2: the copy check reads the rev it wrote, whole and opaque", () => {
  it("a read that reports another rev or make: 'palette copy check skipped: the site changed'; the build stands", async () => {
    for (const over of [{ rev: 2 }, { makeId: "m_" + "e".repeat(32) }]) {
      const { ctx } = makeCtx({ itemIds: ["it_a", "it_b"], routes: { [`GET /makes/${MAKE}/site`]: () => [200, readView(A, [], over)] } });
      const out = parse(await H.build_site(ctx, input(dir())));
      expect(out.rev).toBe(1);
      expect(out.warnings).toEqual(["palette copy check skipped: the site changed"]);
    }
  });

  it("a truncated theme: definite matches still warn, and the check says it was incomplete", async () => {
    const { ctx } = makeCtx({ itemIds: ["it_a", "it_b"], routes: { [`GET /makes/${MAKE}/site`]: () => [200, readView(A, [], { truncated: true })] } });
    const out = parse(await H.build_site(ctx, input(dir())));
    expect(out.warnings).toEqual([expect.stringContaining("palette closely matches reference it_a"), "palette copy check incomplete: the site's theme was cut to fit"]);
  });

  it("colours whose every use is translucent do not count; opaque ones do", async () => {
    const quiet = makeCtx({ itemIds: ["it_a", "it_b"], theme: { colors: A } });
    quiet.ctx.api = ((old) => async (path: string, init?: RequestInit) => (path.includes("view=read") ? json(200, readView(A, [], { translucent: A })) : old(path, init)))(quiet.ctx.api);
    expect(parse(await H.build_site(quiet.ctx, input(dir()))).warnings).toEqual([]);
    const mixed = makeCtx({ itemIds: ["it_a", "it_b"] });
    mixed.ctx.api = ((old) => async (path: string, init?: RequestInit) => (path.includes("view=read") ? json(200, readView(A, [], { translucent: [A[2]!] })) : old(path, init)))(mixed.ctx.api);
    expect(parse(await H.build_site(mixed.ctx, input(dir()))).warnings).toEqual(["palette closely matches reference it_a (#ff6f59, #254441); derive it unless the person asked for the exact colours"]);
  });

  it("fix 2 B2: a palette entry whose every token use is translucent does not count; a duplicate entry or a literal with an opaque use still does", async () => {
    const withRead = (palette: string[], colors: string[], over: Parameters<typeof readView>[2]) => {
      const c = makeCtx({ itemIds: ["it_a", "it_b"] });
      c.ctx.api = ((old) => async (path: string, init?: RequestInit) => (path.includes("view=read") ? json(200, readView(colors, palette, over)) : old(path, init)))(c.ctx.api);
      return c.ctx;
    };
    expect(parse(await H.build_site(withRead(A, [], { translucentPalette: [0, 1, 2] }), input(dir()))).warnings).toEqual([]);
    expect(parse(await H.build_site(withRead(A, [], { translucentPalette: [2] }), input(dir()))).warnings).toEqual(["palette closely matches reference it_a (#ff6f59, #254441); derive it unless the person asked for the exact colours"]);
    expect(parse(await H.build_site(withRead([A[0]!, A[0]!, A[1]!], [], { translucentPalette: [0] }), input(dir()))).warnings).toEqual(["palette closely matches reference it_a (#ff6f59, #254441); derive it unless the person asked for the exact colours"]);
    expect(parse(await H.build_site(withRead(A, [A[0]!], { translucentPalette: [0, 1] }), input(dir()))).warnings).toEqual(["palette closely matches reference it_a (#ff6f59, #f2e8cf); derive it unless the person asked for the exact colours"]);
  });
});
