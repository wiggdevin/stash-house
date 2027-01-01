// @vitest-environment node
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tempStore } from "../../agent/server/helpers";
import { fixtureScope } from "../../fixture-store";
import { loadLegacyFixture, type LegacyFixtureName } from "./legacy-fixtures";
import { BASE, expectFullSiteRender, H, initLibrary, liveRun, siteSnapshot } from "./server-helpers";

const lib = vi.hoisted(() => ({ files: {} as Record<string, string>, fonts: {} as Record<string, string>, throwing: false, reads: 0 }));
vi.mock("@/maker/site/resolve", async (orig) => {
  const { readFileSync: read } = await import("node:fs");
  return {
    ...(await orig<object>()),
    resolveSiteMedia: (ref: { itemId: string }) => {
      lib.reads++;
      if (lib.throwing) throw new Error("live resolver called during a read");
      const f = lib.files[ref.itemId];
      return f ? { file: f, bytes: read(f).length } : null;
    },
    resolveSiteFonts: (ids: readonly string[]) => {
      lib.reads++;
      if (lib.throwing) throw new Error("live font resolver called during a read");
      return { fonts: ids.flatMap((itemId) => (lib.fonts[itemId] ? [{ itemId, family: "Grotesk", files: [{ file: lib.fonts[itemId], format: "woff2", style: "normal", variable: true }] }] : [])), warnings: [] };
    },
  };
});

const dir = tempStore("site-read-change");
initLibrary(dir);
const { getStore, MakeStore, makePath } = await import("@stash/data");
const { createCanvasDoc, createFrame, getFrame, listFrames, LOCAL, setFrameMake, setLocked, showSitePages } = await import("@stash/doc");
const { SITE_READ_MAX_BYTES, SITE_READ_THEME_MAX_BYTES, SiteReadSchema, SiteReadThemedSchema } = await import("@stash/schema");
const { buildSiteRev, siteState } = await import("@/maker/site/service");
const { buildSite } = await import("@stash/maker/site");
const { siteTailwindDir } = await import("@/maker/site/paths");
const { TOOL_HANDLERS: T, UNTRUSTED_PREFIX } = await import("@stash/agent/tools");
const { readConfig } = await import("@stash/agent/config");
const stateRoute = await import("@/app/api/makes/[makeId]/site/route");
const changeRoute = await import("@/app/api/makes/[makeId]/site/change/route");
const editRoute = await import("@/app/api/makes/[makeId]/site/edit/route");
const { agentGlobals } = await import("@/agent-server/state");

type Doc = ReturnType<typeof createCanvasDoc>;
type Ctx = import("@stash/agent/tools").ToolContext;
type ReadOut = import("@stash/schema").SiteReadThemed & { truncated: boolean; note?: string };
type Call = { path: string; method: string; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

const src = join(dir, "src");
mkdirSync(src, { recursive: true });
lib.files.img_1 = join(src, "img1.jpg"); writeFileSync(lib.files.img_1, "image-bytes-1");
lib.files.img_2 = join(src, "img2.jpg"); writeFileSync(lib.files.img_2, "owned-unbranded-photo-bytes");
lib.fonts.font_grotesk = join(src, "grotesk.woff2"); writeFileSync(lib.fonts.font_grotesk, "font-bytes");

const CANVAS = "c_s3b2b";
const sc = fixtureScope(CANVAS, "c_other");
const store = () => getStore(sc);
const deps = () => ({ defaultFontFile: null }) as never;
const page = (id: string, rev: number, file = "index.html") => readFileSync(join(makePath(id, `site/r${rev}`).abs, file), "utf8");
const ids = (html: string, re: RegExp) => [...html.matchAll(re)].map((m) => m[1]!);
const snap = (id: string) => siteSnapshot((m) => new MakeStore(store()).get(m), (m) => siteState(m, store()).versions, makePath(id, "site").abs, id);
const fullRender = (id: string, rev: number) => expectFullSiteRender({
  id, rev, revDir: makePath(id, `site/r${rev}`).abs, mediaDir: makePath(id, "site/media").abs,
  make: new MakeStore(store()).get(id)!, buildSite, tailwindDir: siteTailwindDir(),
});

const SPEC = {
  title: "Studio", lang: "en", mode: "static" as const, palette: ["#101010", "#fafafa"], fontItemIds: [] as string[],
  header: { html: `<nav class="flex gap-4"><a href="index">Home</a><a href="about">About</a></nav>` },
  footer: { html: `<p class="text-sm">Made by Studio</p>` },
  pages: [
    {
      path: "index", title: "Home",
      sections: [
        { key: "hero", name: "Hero", html: `<section class="p-8"><h1 class="text-5xl">Hello there</h1><p>Intro text</p><img src="stash:img_1" class="w-full" alt="Hero image"></section>` },
        { key: "work", name: "Work", html: `<h2 id="anchor-work" class="text-3xl">Work</h2><p>Work text</p><a href="https://example.com/">Elsewhere</a>` },
        { key: "quote", name: "Quote", html: `<blockquote><p>A quote</p></blockquote>` },
      ],
    },
    { path: "about", title: "About", sections: [{ key: "team", name: "Team", html: `<h2>Team</h2><p>We are a team.</p>` }] },
  ],
};
const THEMED_SPEC = {
  ...SPEC,
  header: { html: `<nav class="flex gap-4 bg-[#C2562B]"><a href="index" class="text-white">Home</a><a href="about" class="text-[#F5EDE3]">About</a></nav>` },
  footer: { html: `<p class="text-sm text-[#F5EDE3]/70">Made by Studio</p>` },
  pages: [
    {
      path: "index", title: "Home",
      sections: [
        { key: "hero", name: "Hero", html: `<section class="p-8 bg-[#1C1410]"><h1 class="font-serif text-5xl md:text-7xl leading-[1.05] max-w-3xl">Hello there</h1><p>Intro text</p><img src="stash:img_1#assets[0]" class="w-full" alt="Hero image"></section>` },
        { key: "work", name: "Work", html: `<h2 id="anchor-work" class="text-3xl">Work</h2><p>Work text</p>` },
        { key: "many", name: "Many", html: Array.from({ length: 300 }, (_, i) => `<p class="text-sm">Paragraph ${i} ${"y".repeat(80)}</p>`).join("") + `<h3 class="text-xl md:text-2xl">Last heading</h3>` },
      ],
    },
    { path: "about", title: "About", sections: [{ key: "team", name: "Team", html: `<h2 class="text-stone-900">Team</h2>` }] },
  ],
};

async function bound(spec: unknown = SPEC, opts: { build?: boolean } = {}): Promise<{ id: string; doc: Doc; frame: string }> {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
  const id = new MakeStore(store()).ensure({ canvasId: CANVAS, frameId: frame, makeType: "site", title: "Studio" }).id;
  setFrameMake(doc, frame, id, LOCAL);
  lib.throwing = false;
  if (opts.build !== false) await buildSiteRev(sc, id, spec as never, { expectRev: 0, deps: deps() });
  return { id, doc, frame };
}
async function boundLegacy(name: LegacyFixtureName) {
  const b = await bound(SPEC, { build: false });
  loadLegacyFixture(store(), b.id, makePath(b.id, "site").abs, name);
  return b;
}

function agent(doc: Doc, opts: { selected?: string[]; canvasId?: string; run?: string; during?: (c: Call) => void } = {}) {
  const calls: Call[] = [];
  const ctx: Ctx = {
    config: readConfig({
      STASH_API: `${BASE}/api`, STASH_SYNC: "ws://127.0.0.1:5347", STASH_AGENT_NAME: "chat",
      STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: opts.canvasId ?? CANVAS }),
      STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: opts.selected ?? [], itemIds: [] }),
      STASH_AGENT_RUN: opts.run ?? "r_" + "c".repeat(32),
    }),
    canvas: doc, budget: { generations: 0, removals: 0 },
    async api(path, init) {
      const c: Call = { path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(c);
      opts.during?.(c);
      const req = new Request(`${BASE}/api${path}`, {
        method: c.method,
        headers: { ...H, ...(opts.run ? { "x-stash-agent-run": opts.run } : {}), ...(init?.body ? { "content-type": "application/json" } : {}) },
        ...(init?.body ? { body: String(init.body) } : {}),
      });
      const m = /^\/makes\/([^/?]+)\/site(\/[a-z]+)?(\?.*)?$/.exec(path);
      if (!m) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      const rctx = { params: Promise.resolve({ makeId: m[1]! }) };
      if (!m[2] && c.method === "GET") return stateRoute.GET(req as never, rctx);
      if (m[2] === "/change") return changeRoute.POST(req as never, rctx);
      if (m[2] === "/edit") return editRoute.POST(req as never, rctx);
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    },
  };
  return { ctx, calls };
}

const out = (s: unknown) => {
  const text = String(s);
  expect(text.startsWith(UNTRUSTED_PREFIX + "\n")).toBe(true);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(SITE_READ_MAX_BYTES);
  return JSON.parse(text.slice(UNTRUSTED_PREFIX.length + 1));
};
const read = async (ctx: Ctx, frameId: string, filter: { page?: string; section?: string; stashId?: string } = {}): Promise<ReadOut> =>
  out(await T.read_site(ctx, { frameId, ...filter }));
const routeRead = (id: string, q = "view=read") =>
  stateRoute.GET(new Request(`${BASE}/api/makes/${id}/site?${q}`, { headers: H }) as never, { params: Promise.resolve({ makeId: id }) });
const el = (r: ReadOut, pagePath: string, text: string) => {
  const e = r.fragments.filter((f) => f.page === pagePath).flatMap((f) => f.elements).find((x) => x.text === text);
  if (!e) throw new Error(`no element "${text}" on ${pagePath}`);
  return e;
};

let tally = { accepted: 0, refused: 0 };
const handlerCalls = vi.spyOn(T, "change_site");
beforeEach(() => { tally = { accepted: 0, refused: 0 }; handlerCalls.mockClear(); });
afterEach(() => expect(handlerCalls.mock.calls.length).toBe(tally.accepted + tally.refused));

async function changeSite(ctx: Ctx, input: Parameters<typeof T.change_site>[1]): Promise<string> {
  const before = new MakeStore(store()).list().map((m) => [m.id, snap(m.id)] as const);
  let raw: string;
  try {
    raw = String(await T.change_site(ctx, input));
  } catch (e) {
    for (const [id, s] of before) expect(snap(id)).toEqual(s);
    tally.refused++;
    throw e;
  }
  const res = out(raw) as { makeId: string; rev: number };
  await fullRender(res.makeId, res.rev);
  tally.accepted++;
  return raw;
}
const change = async (ctx: Ctx, frameId: string, expectRev: number, ops: import("@stash/schema").SiteWriteOp[]) =>
  out(await changeSite(ctx, { frameId, expectRev, ops }));

describe("read_site & change_site core projection, sanitization, shared headers, and legacy lift", () => {
  it("projects bound make strictly, edits via stashId, writes nothing on read, and hides private fields", async () => {
    const a = await bound();
    const b = await bound({ ...SPEC, title: "Other site" });
    const { ctx, calls } = agent(a.doc, { selected: [a.frame] });
    const first = await read(ctx, a.frame);
    expect(first).toMatchObject({ makeId: a.id, rev: 1, title: "Studio", truncated: false });
    expect(first.note).toBeUndefined();
    expect(calls.every((c) => c.path.startsWith(`/makes/${a.id}/`))).toBe(true);
    expect(JSON.stringify(first)).not.toContain(b.id);
    expect(first.fragments.map((f) => `${f.page}:${f.part}:${f.key ?? ""}`)).toEqual([
      "index:header:", "index:section:hero", "index:section:work", "index:section:quote", "index:footer:",
      "about:header:", "about:section:team", "about:footer:",
    ]);
    expect(el(first, "index", "Elsewhere")).toMatchObject({ tag: "a", href: "https://example.com/", alt: null });
    expect(first.fragments.find((f) => f.key === "hero")!.elements.find((e) => e.tag === "img")).toMatchObject({ text: null, href: null, alt: "Hero image" });
    expect(first.fragments.find((f) => f.key === "quote")!.elements.find((e) => e.tag === "blockquote")).toMatchObject({ text: null });

    const target = el(first, "index", "Work text");
    expect((await change(ctx, a.frame, 1, [{ op: "text", page: "index", stashId: target.stashId, text: "Work, rewritten" }])).rev).toBe(2);
    const after = await read(ctx, a.frame);
    expect(el(after, "index", "Work, rewritten").stashId).toBe(target.stashId);
    expect((new MakeStore(store()).get(a.id)!.spec as typeof SPEC).pages[0]!.sections[1]!.html).toContain("<p>Work, rewritten</p>");

    const before = snap(a.id);
    const frames = listFrames(a.doc).length;
    const makes = new MakeStore(store()).list().length;
    await read(ctx, a.frame);
    await read(ctx, a.frame, { page: "about" });
    expect(snap(a.id)).toEqual(before);
    expect(listFrames(a.doc)).toHaveLength(frames);
    expect(new MakeStore(store()).list()).toHaveLength(makes);

    SiteReadThemedSchema.parse({ makeId: after.makeId, rev: after.rev, title: after.title, pages: after.pages, fragments: after.fragments, theme: after.theme });
    expect(Object.keys(after).sort()).toEqual(["fragments", "makeId", "pages", "rev", "theme", "title", "truncated"]);
    const stripped = structuredClone(after);
    for (const f of stripped.fragments) for (const e of f.elements) if (e.resolved) e.resolved.src = "";
    expect(JSON.stringify(stripped)).not.toContain("media/");
    for (const bad of ["anchor", "bindings", "provenance", "canvasId", "frameId", "lastExport", "<", dir, '"file"', "start", '"html"']) expect(JSON.stringify(after)).not.toContain(bad);
  });

  it("handles non-text elements, shared nav page-specific ids, dropped/repaired nodes, authored roots, and high ids", async () => {
    // Sanitized text + non-text div/img + authored roots
    const s = await bound({
      ...SPEC, header: { html: `<nav><a href="index">Home</a></nav>` }, footer: { html: `<p>Made</p>` },
      pages: [{
        path: "index", title: "Home", sections: [
          { key: "a", name: "A", html: `<p onclick="x()">Safe &amp; sound</p><div><p>Inner</p></div><img src="stash:img_1" alt="An image"><img src="stash:missing" alt="gone">` },
          { key: "c", name: "C", html: `<p>Before</p><table><p>Moved</p></table><p>After</p>` },
          { key: "r", name: "Rooted", html: `<section><h2>Title</h2><p>Body</p></section>` },
          { key: "t", name: "Text root", html: `<section>Plain words</section>` },
        ],
      }, { path: "about", title: "About", sections: [{ key: "b", name: "B", html: `<p>Bee</p>` }] }],
    });
    const { ctx } = agent(s.doc, { selected: [s.frame] });
    const r = await read(ctx, s.frame);
    expect(JSON.stringify(r)).not.toMatch(/onclick|x\(\)|Moved/);
    expect(r.fragments.find((f) => f.key === "a")!.elements.filter((e) => e.tag === "img")).toHaveLength(1);
    expect(r.fragments.find((f) => f.key === "r")!.elements.map((e) => e.tag)).toEqual(["h2", "p"]);
    expect(r.fragments.find((f) => f.key === "t")!.elements).toEqual([expect.objectContaining({ tag: "section", text: "Plain words", removable: false })]);

    const div = r.fragments.find((f) => f.key === "a")!.elements.find((e) => e.tag === "div")!;
    await expect(changeSite(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "text", page: "index", stashId: div.stashId, text: "x" }] })).rejects.toThrow(/operation 0: .*nested elements/);
    await expect(changeSite(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "remove_element", page: "index", stashId: r.fragments.find((f) => f.key === "t")!.elements[0]!.stashId }] })).rejects.toThrow(/operation 0: remove the section instead of its authored root/);

    const homeIdx = r.fragments.find((f) => f.page === "index" && f.part === "header")!.elements.find((e) => e.text === "Home")!;
    const homeAbt = r.fragments.find((f) => f.page === "about" && f.part === "header")!.elements.find((e) => e.text === "Home")!;
    expect(homeIdx.stashId).not.toBe(homeAbt.stashId);
    await expect(changeSite(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "text", page: "about", stashId: homeIdx.stashId, text: "Start" }] })).rejects.toThrow(/operation 0:/);

    const maxPageId = (rd: ReadOut, pg: string) => Math.max(...rd.fragments.filter((f) => f.page === pg).flatMap((f) => f.elements.map((e) => parseInt(e.stashId.slice(1), 36))));
    const maxIdx = maxPageId(r, "index"), maxAbt = maxPageId(r, "about");
    const inner = el(r, "index", "Inner");
    const img = r.fragments.find((f) => f.key === "a")!.elements.find((e) => e.tag === "img")!;
    await change(ctx, s.frame, 1, [
      { op: "text", page: "index", stashId: inner.stashId, text: "Inner 2" },
      { op: "remove_element", page: "index", stashId: img.stashId },
      { op: "text", page: "about", stashId: homeAbt.stashId, text: "Start" },
      { op: "insert", page: "index", html: `<p>Fresh copy</p>`, name: "Fresh", position: { after: "a" } },
      { op: "section", key: "b", html: `<h3>Replaced</h3>` },
    ]);
    for (const f of ["index.html", "about.html"]) expect(page(s.id, 2, f)).toMatch(/>Start<\/a>/);
    const r2 = await read(ctx, s.frame);
    expect(parseInt(el(r2, "index", "Fresh copy").stashId.slice(1), 36)).toBeGreaterThan(maxIdx);
    expect(parseInt(el(r2, "about", "Replaced").stashId.slice(1), 36)).toBeGreaterThan(maxAbt);
    expect((await read(ctx, s.frame, { page: "index", section: "@header" })).fragments).toHaveLength(1);
  });

  it("lifts legacy edits read-only, refuses kept-spec/rev-0, and bounds large/multibyte reads cleanly", async () => {
    const old = await boundLegacy("old-edit");
    const { ctx } = agent(old.doc, { selected: [old.frame] });
    const before = snap(old.id);
    const r = await read(ctx, old.frame);
    expect(r.rev).toBe(2);
    expect(snap(old.id)).toEqual(before);
    expect(siteState(old.id, store()).versions[0]!.specSync).toBeUndefined();
    const edited = r.fragments.flatMap((f) => f.elements).find((e) => e.text?.includes("Hello edited"))!;
    await change(ctx, old.frame, 2, [{ op: "text", page: "index", stashId: edited.stashId, text: "Hello again" }]);
    expect(page(old.id, 3)).toContain("Hello again");

    const kept = await boundLegacy("old-restore-no-spec");
    const kb = snap(kept.id);
    await expect(T.read_site(agent(kept.doc, { selected: [kept.frame] }).ctx, { frameId: kept.frame })).rejects.toThrow(/This version cannot be edited in place/);
    expect(snap(kept.id)).toEqual(kb);
    const fresh = await bound(SPEC, { build: false });
    await expect(T.read_site(agent(fresh.doc, { selected: [fresh.frame] }).ctx, { frameId: fresh.frame })).rejects.toThrow(/has not been built yet|not the unlocked own frame/);

    // Bounded route + tool truncation + filters + multibyte/quote clipping
    const manyHtml = Array.from({ length: 500 }, (_, i) => `<p>Paragraph ${i}</p>`).join("");
    const big = await bound({ ...SPEC, header: undefined, footer: undefined, pages: [{ path: "index", title: "Home", sections: [{ key: "many", name: "Many", html: manyHtml }, { key: "s2", name: "S2", html: "<p>End</p>" }] }] });
    const routeRes = await routeRead(big.id);
    const rawBody = await routeRes.text();
    expect(Buffer.byteLength(rawBody)).toBeLessThanOrEqual(SITE_READ_MAX_BYTES + 1024);
    const parsed = SiteReadSchema.parse(JSON.parse(rawBody));
    expect(parsed).toMatchObject({ truncated: true, total: { fragments: 2, elements: 501 } });
    parsed.fragments[0]!.elements.forEach((e, i) => expect(e).toMatchObject({ tag: "p", text: `Paragraph ${i}` }));
    const bc = agent(big.doc, { selected: [big.frame] }).ctx;
    expect((await read(bc, big.frame)).note).toMatch(/of 501 elements/);
    expect((await read(bc, big.frame, { page: "index", section: "s2" })).truncated).toBe(false);
    await expect(T.read_site(bc, { frameId: big.frame, page: "nope" })).rejects.toThrow(/no page "nope"/);
    await expect(T.read_site(bc, { frameId: big.frame, page: "index", section: "nope" })).rejects.toThrow(/no section "nope"/);
    await expect(T.read_site(bc, { frameId: big.frame, section: "s2" })).rejects.toThrow(/needs its page/);

    const quotes = '"'.repeat(5000);
    const emoji = "\u{1F600}".repeat(1500) + "é".repeat(1000);
    const heavy = await bound({ ...SPEC, header: undefined, footer: undefined, pages: [{ path: "index", title: "Home", sections: [{ key: "q", name: "Q", html: `<p>${"x".repeat(6000)}</p><p>${quotes}</p><p>${emoji}</p>` }, { key: "e", name: "E", html: `<p>${emoji}</p>` }] }] });
    const hc = agent(heavy.doc, { selected: [heavy.frame] }).ctx;
    const hr = await read(hc, heavy.frame);
    expect(hr.truncated).toBe(true);
    expect(hr.fragments[0]!.elements[0]).toMatchObject({ clipped: true, text: "x".repeat(5000) });
    expect((await read(hc, heavy.frame, { page: "index", section: "e" })).fragments[0]!.elements[0]!.text).toBe(emoji);
  });
});

describe("authority, errors, budget, and summaries", () => {
  it("enforces frame/canvas/lock/mid-flight authority and dead-run checks for read_site and change_site", async () => {
    for (const tool of ["read_site", "change_site"] as const) {
      const s = await bound();
      const other = createFrame(s.doc, { makeType: "site", presetId: "site-desktop", x: 3000, y: 0 }, LOCAL);
      const [view] = showSitePages(s.doc, s.frame, [{ path: "about", title: "About" }], LOCAL);
      const before = snap(s.id);
      const runTool = (ctx: Ctx, frameId: string) => tool === "read_site" ? T.read_site(ctx, { frameId }) : changeSite(ctx, { frameId, expectRev: 1, ops: [{ op: "remove_section", key: "quote" }] });
      for (const [a, fid] of [
        [agent(s.doc, { selected: [s.frame], canvasId: "c_other" }), s.frame],
        [agent(s.doc, { selected: [other] }), other],
        [agent(s.doc, { selected: ["nope"] }), "nope"],
        [agent(s.doc, { selected: [view!] }), view!],
        [agent(s.doc, { selected: [] }), s.frame],
      ] as [ReturnType<typeof agent>, string][]) {
        const err = await runTool(a.ctx, fid).then(() => null, (e: Error) => e);
        expect(err).toBeInstanceOf(Error);
        expect(err!.message).not.toMatch(/Hello|Studio|hero|Work/);
        expect(a.calls.filter((c) => c.method === "POST" || c.path.includes("view=read"))).toEqual([]);
      }
      setLocked(s.doc, [s.frame], true, LOCAL);
      await expect(runTool(agent(s.doc, { selected: [s.frame] }).ctx, s.frame)).rejects.toThrow(/not the unlocked own frame/);
      setLocked(s.doc, [s.frame], false, LOCAL);
      expect(snap(s.id)).toEqual(before);

      // Lock mid-GET refuses
      const mid = agent(s.doc, { selected: [s.frame], during: (c) => c.method === "GET" && !c.path.includes("?") && setLocked(s.doc, [s.frame], true, LOCAL) });
      await expect(runTool(mid.ctx, s.frame)).rejects.toThrow(/not the unlocked own frame/);
      setLocked(s.doc, [s.frame], false, LOCAL);
      expect(String(await runTool(agent(s.doc, { selected: [s.frame] }).ctx, s.frame))).toContain(s.id);
    }

    // Rebind mid-read & dead run header
    const s = await bound();
    const other = await bound({ ...SPEC, title: "Other" });
    const rebind = agent(s.doc, { selected: [s.frame], during: (c) => c.path.includes("view=read") && setFrameMake(s.doc, s.frame, other.id, LOCAL) });
    await expect(T.read_site(rebind.ctx, { frameId: s.frame })).rejects.toThrow(/changed while it was read\. Nothing was read\./);
    expect(getFrame(s.doc, s.frame)!.makeId).toBe(other.id);
    const s2 = await bound();
    agentGlobals().runs.delete("r_" + "d".repeat(32));
    await expect(T.read_site(agent(s2.doc, { selected: [s2.frame], run: "r_" + "d".repeat(32) }).ctx, { frameId: s2.frame })).rejects.toThrow(/this agent run is not live/);
  });

  it("reports indexed op errors, stale revs, budget/1MiB limits, and warning summaries", async () => {
    const { summarize } = await import("@/agent-server/runner");
    const { lastMakeIdOf } = await import("@/agent-server/last-built");
    const { toolSummaryText } = await import("@/agent-ui/thread");
    const s = await bound({ ...SPEC, header: { html: `<nav><a href="#anchor-work">Work</a></nav>` } });
    const { ctx, calls } = agent(s.doc, { selected: [s.frame] });
    const r = await read(ctx, s.frame);
    expect(ctx.budget.maker?.siteEdits ?? 0).toBe(0);

    await expect(changeSite(ctx, {
      frameId: s.frame, expectRev: 1, ops: [
        { op: "text", page: "index", stashId: el(r, "index", "Intro text").stashId, text: "One" },
        { op: "insert", page: "index", html: "<p>Two</p>", position: { at: "end" } },
        { op: "remove_section", key: "no-such-key" },
      ],
    })).rejects.toThrow(/^operation 2: /);
    expect(ctx.budget.maker?.siteEdits).toBe(1);

    const postsBefore = calls.filter((c) => c.method === "POST").length;
    const hugeOps = Array.from({ length: 30 }, () => ({ op: "insert" as const, page: "index", html: "<p>" + "x".repeat(39_000) + "</p>", position: { at: "end" as const } }));
    await expect(changeSite(ctx, { frameId: s.frame, expectRev: 1, ops: hugeOps })).rejects.toThrow(/at most 1048576 bytes \(1 MiB\)/);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(postsBefore);

    const raw = await changeSite(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "remove_section", key: "work" }] });
    await expect(changeSite(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "remove_section", key: "quote" }] })).rejects.toThrow(/\(current rev 2\)$/);

    const changeLine = summarize("change_site", raw);
    const warned = `site rev 2; warnings: page "index": link #anchor-work has no target | page "about": link #anchor-work has no target`;
    expect(changeLine).toBe(`${warned}, make ${s.id}`);
    const readLine = summarize("read_site", String(await T.read_site(ctx, { frameId: s.frame })));
    expect(readLine).toMatch(/^read site rev 2: \d+ elements$/);
    const ev = (name: string, summary: string) => ({ type: "tool_result", name, ok: true, summary });
    const msg = (events: unknown[]) => ({ role: "assistant", events }) as never;
    expect(lastMakeIdOf([msg([ev("change_site", changeLine)])])).toBe(s.id);
    expect(lastMakeIdOf([msg([ev("read_site", readLine)])])).toBeNull();
    expect(lastMakeIdOf([msg([ev("change_site", changeLine), ev("read_site", readLine)])])).toBe(s.id);
    expect(toolSummaryText({ name: "change_site", summary: changeLine } as never)).toBe(warned);
  });
});

describe("detail read, theme inventory, p1/D1 fixtures, and granted style/font changes", () => {
  it("returns exact detail read past truncation with classes/media/theme without live resolver, and enforces refusals", async () => {
    const s = await bound(THEMED_SPEC);
    const { ctx, calls } = agent(s.doc, { selected: [s.frame] });
    const [last] = ids(page(s.id, 1), /<h3[^>]*data-stash-id="([^"]+)"/g);
    const section = await read(ctx, s.frame, { page: "index", section: "many" });
    expect(section.truncated).toBe(true);
    const one = await read(ctx, s.frame, { page: "index", stashId: last });
    expect(one.truncated).toBe(false);
    expect(one.fragments[0]!.elements).toEqual([{ stashId: last, tag: "h3", text: "Last heading", href: null, alt: null, classes: "text-xl md:text-2xl" }]);
    expect(Buffer.byteLength(JSON.stringify(one.theme))).toBeLessThanOrEqual(SITE_READ_THEME_MAX_BYTES);
    expect(one.theme).toEqual({
      palette: ["#101010", "#fafafa"], fonts: [],
      colors: [{ rgb: "#F5EDE3", count: 2 }, { rgb: "#1C1410", count: 1 }, { rgb: "#C2562B", count: 1 }],
      named: [{ token: "text-stone-900", count: 1, places: [{ page: "about", section: "team" }] }, { token: "text-white", count: 1, places: [{ page: "index", section: "@header" }] }],
    });
    expect(SiteReadThemedSchema.parse(await (await routeRead(s.id, `view=read&page=index&stashId=${last}`)).json()).theme).toEqual(one.theme);

    // Throwing live resolver proves read uses only stored bindings
    lib.throwing = true; lib.reads = 0;
    try {
      const hero = await read(ctx, s.frame, { page: "index", section: "hero" });
      const img = hero.fragments[0]!.elements.find((e) => e.tag === "img")!;
      expect(img).toMatchObject({ alt: "Hero image", media: "stash:img_1#assets[0]", classes: "w-full" });
      expect(hero.fragments[0]!.elements[0]).toMatchObject({ tag: "section", classes: "p-8 bg-[#1C1410]", removable: false });
      expect(lib.reads).toBe(0);
    } finally { lib.throwing = false; }

    // Route & tool filter refusals
    const [h1] = ids(page(s.id, 1), /<h1[^>]*data-stash-id="([^"]+)"/g);
    const [wrapper] = ids(page(s.id, 1), /<section data-stash-id="([^"]+)"[^>]*aria-label="Work"/g);
    for (const [q, status, re] of [
      [`view=read&stashId=${h1}`, 400, /needs its page/], [`view=read&section=hero`, 400, /needs its page/],
      [`view=read&page=index&section=hero&stashId=${h1}`, 400, /not both/], [`view=read&page=index&stashId=s9zzz`, 404, /no element/],
      [`view=read&page=about&stashId=${h1}`, 404, /no element/], [`view=read&page=index&stashId=${wrapper}`, 400, /generated wrapper/],
    ] as [string, number, RegExp][]) {
      const res = await routeRead(s.id, q);
      expect(res.status, q).toBe(status);
      expect((await res.json()).error, q).toMatch(re);
    }
    calls.length = 0;
    await expect(T.read_site(ctx, { frameId: s.frame, stashId: h1 })).rejects.toThrow(/needs its page/);
    await expect(T.read_site(ctx, { frameId: s.frame, page: "index", section: "hero", stashId: h1 })).rejects.toThrow(/not both/);
    expect(calls).toEqual([]);

    // Read/write agreement: class_conflict, no_effect, size swap, header class edit
    const rec = (await read(ctx, s.frame, { page: "index", stashId: h1 })).fragments[0]!.elements[0]!;
    const imgEl = (await read(ctx, s.frame, { page: "index", section: "hero" })).fragments[0]!.elements.find((e) => e.tag === "img")!;
    await expect(changeSite(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "class", page: "index", stashId: h1!, add: [rec.classes!.split(" ")[0]!] }] })).rejects.toThrow(/already present/);
    await expect(changeSite(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "class", page: "index", stashId: h1!, add: ["text-6xl"] }] })).rejects.toThrow(/conflicts with "text-5xl"/);
    await expect(changeSite(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "media", page: "index", stashId: imgEl.stashId, src: imgEl.media! }] })).rejects.toThrow(/already uses that reference/);
    await change(ctx, s.frame, 1, [{ op: "class", page: "index", stashId: h1!, remove: ["text-5xl", "md:text-7xl"], add: ["text-6xl", "md:text-8xl"] }]);
    const homeAbt = (await read(ctx, s.frame, { page: "about", section: "@header" })).fragments[0]!.elements.find((e) => e.text === "Home")!;
    await change(ctx, s.frame, 2, [{ op: "class", page: "about", stashId: homeAbt.stashId, remove: ["text-white"], add: ["text-[#F2E8CF]"] }]);
    for (const f of ["index.html", "about.html"]) expect(page(s.id, 3, f)).toMatch(/class="text-\[#F2E8CF\]"[^>]*>Home</);
    expect((await read(ctx, s.frame)).theme.colors).toContainEqual({ rgb: "#F2E8CF", count: 1 });
  });

  it("checks p1 fixture theme, D1 owned photo section & media swap, granted palette+fonts, CJK exact read, and CSS verification", async () => {
    const P1 = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "s3b3b", "p1-spec.json"), "utf8"));
    const p1 = await bound(P1);
    expect(ids(page(p1.id, 1), /data-stash-id="([^"]+)"/g)).toHaveLength(94);
    const p1Read = await read(agent(p1.doc, { selected: [p1.frame] }).ctx, p1.frame, { page: "index" });
    expect(p1Read.truncated).toBe(false);
    expect(p1Read.theme.colors).toHaveLength(8);
    expect(p1Read.theme.colors.reduce((n, c) => n + c.count, 0)).toBe(59);
    expect(p1Read.theme.named.filter((n) => /white/.test(n.token)).reduce((n, c) => n + c.count, 0)).toBe(7);

    // D1 section & media swap
    const D1 = {
      ...THEMED_SPEC,
      pages: [{
        path: "index", title: "Home", sections: [
          { key: "hero", name: "Hero", html: `<section class="p-8"><h1 class="text-5xl">Hello there</h1><p>Intro text</p></section>` },
          { key: "work", name: "Work", html: `<h2 class="text-3xl">Work</h2><p>Work text</p><img src="stash:img_1#assets[0]" class="w-full" alt="Work sample">` },
        ],
      }, THEMED_SPEC.pages[1]!],
    };
    const d1 = await bound(D1);
    const dc = agent(d1.doc, { selected: [d1.frame] }).ctx;
    const wImg = (await read(dc, d1.frame, { page: "index", section: "work" })).fragments[0]!.elements.find((e) => e.tag === "img")!;
    await change(dc, d1.frame, 1, [{ op: "media", page: "index", stashId: wImg.stashId, src: "stash:img_2#assets[0]" }]);
    const mediaTag = new RegExp(`<img[^>]*data-stash-id="${wImg.stashId}"[^>]*>`).exec(page(d1.id, 2))![0];
    expect(readFileSync(join(makePath(d1.id, "site").abs, /src="(media\/[^"]+)"/.exec(mediaTag)![1]!), "utf8")).toBe("owned-unbranded-photo-bytes");
    await change(dc, d1.frame, 2, [{ op: "section", key: "hero", html: `<section class="grid grid-cols-1 md:grid-cols-2 gap-8"><img src="stash:img_2#assets[0]" alt="Studio photo"></section>` }]);
    expect(page(d1.id, 3, "styles.css")).toMatch(/grid-template-columns:\s*repeat\(2,/);

    // Granted recolor + font
    const RUN = "r_" + "b3".repeat(16);
    const ts = await bound(THEMED_SPEC);
    const tc = agent(ts.doc, { selected: [ts.frame], run: RUN }).ctx;
    const to = ["#0B1D2A", "#E8F1F2", "#F29E4C"];
    try {
      agentGlobals().runs.set(RUN, liveRun(RUN, `canvas:${CANVAS}`, [], sc) as never);
      const r1 = await read(tc, ts.frame);
      const ops = [{ op: "palette" as const, recolor: r1.theme.colors.map((c, i) => ({ from: c.rgb, to: to[i]! })) }, { op: "fonts" as const, itemIds: ["font_grotesk"] }];
      await expect(changeSite(tc, { frameId: ts.frame, expectRev: 1, ops })).rejects.toThrow(/not allowed: font_grotesk\. A site may also use what .* place_assets, .* \[code source_not_found\]$/);
      agentGlobals().runs.set(RUN, liveRun(RUN, `canvas:${CANVAS}`, ["font_grotesk"], sc) as never);
      await change(tc, ts.frame, 1, ops);
      const after = await read(tc, ts.frame);
      expect(after.theme.colors.map((c) => c.rgb).sort()).toEqual(to.sort());
      expect(after.theme.fonts).toEqual([{ itemId: "font_grotesk", role: "display" }]);
    } finally { agentGlobals().runs.delete(RUN); }

    // CJK exact read + compiled-only theme + modified/missing CSS unverified
    const cjk = (n: number, from = 0x4e00) => Array.from({ length: n }, (_, i) => String.fromCodePoint(from + (i % 2000))).join("");
    const cjkS = await bound({ ...SPEC, header: undefined, footer: undefined, pages: [{ path: "index", title: "Home", sections: Array.from({ length: 24 }, (_, i) => ({ key: `s${i}`, name: cjk(80, 0x4e00 + i * 80), html: i === 23 ? `<h1 class="text-5xl">${cjk(5000)}</h1>` : `<p>x</p>` })) }] });
    const h1 = ids(page(cjkS.id, 1), /<h1 data-stash-id="([^"]+)"/g)[0]!;
    const exact = await read(agent(cjkS.doc, { selected: [cjkS.frame] }).ctx, cjkS.frame, { page: "index", stashId: h1 });
    expect(exact.truncated).toBe(false);
    expect(exact.fragments[0]!.elements[0]!.text).toBe(cjk(5000));

    const cssS = await bound({ ...SPEC, header: undefined, footer: undefined, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<h1 class="text-[#123456]/bogus bg-[#ABCDEF] text-white">Hello</h1>` }] }] });
    const cssPath = join(makePath(cssS.id, "site/r1").abs, "styles.css");
    const goodCss = readFileSync(cssPath, "utf8");
    const getTheme = async () => SiteReadThemedSchema.parse(await (await routeRead(cssS.id)).json()).theme;
    expect((await getTheme()).colors).toEqual([{ rgb: "#ABCDEF", count: 1 }]);
    expect((await getTheme()).named.map((n) => n.token)).toEqual(["text-white"]);
    writeFileSync(cssPath, goodCss.replace("#ABCDEF", "#ABCDEE"));
    const tampered = await getTheme();
    expect(tampered.named).toEqual([]);
    expect(tampered.colors).toContainEqual({ rgb: "#ABCDEF", count: 1, unverified: true });
    expect(tampered.colors.every((c) => c.unverified)).toBe(true);
    rmSync(cssPath);
    const missing = await getTheme();
    expect(missing.named).toEqual([]);
    expect(missing.colors).toContainEqual({ rgb: "#ABCDEF", count: 1, unverified: true });
  });
});
