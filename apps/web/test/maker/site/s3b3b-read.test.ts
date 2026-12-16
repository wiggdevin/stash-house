// @vitest-environment node
/**
 * S3b-3b done checks 17 and 18 end to end: read_site's detail read, `classes`, `media` and `theme` through the
 * registered tool handlers and the real site GET and batch routes, on isolated fixture data. The library resolver is a
 * spy that can be made to throw: a read never resolves anything. Every refused or read-only call keeps the full
 * on-disk snapshot.
 */
import { fixtureScope } from "../../fixture-store";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tempStore } from "../../agent/server/helpers";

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

const dir = tempStore("site-s3b3b");
mkdirSync(join(dir, "library"));
writeFileSync(join(dir, "library", "library.json"), JSON.stringify({ version: 1, generated: "2026-12-09", boards: [], items: [] }));
process.env.STASH_DATA_HOME = join(dir, "library");
const { getStore, MakeStore, makePath } = await import("@stash/data");
const { createCanvasDoc, createFrame, LOCAL, setFrameMake } = await import("@stash/doc");
const { SITE_READ_MAX_BYTES, SITE_READ_THEME_MAX_BYTES, SiteReadThemedSchema } = await import("@stash/schema");
const { buildSiteRev, siteState } = await import("@/maker/site/service");
const { buildSite } = await import("@stash/maker/site");
const { siteTailwindDir } = await import("@/maker/site/paths");
const { TOOL_HANDLERS: T, UNTRUSTED_PREFIX } = await import("@stash/agent/tools");
const { readConfig } = await import("@stash/agent/config");
const stateRoute = await import("@/app/api/makes/[makeId]/site/route");
const changeRoute = await import("@/app/api/makes/[makeId]/site/change/route");
const { agentGlobals } = await import("@/agent-server/state");

type Doc = ReturnType<typeof createCanvasDoc>;
type Ctx = import("@stash/agent/tools").ToolContext;
type ReadOut = import("@stash/schema").SiteReadThemed & { truncated: boolean; note?: string };

const src = join(dir, "src");
mkdirSync(src, { recursive: true });
lib.files.img_1 = join(src, "img1.jpg");
writeFileSync(lib.files.img_1, "image-bytes-1");
lib.files.img_2 = join(src, "img2.jpg");
lib.fonts.font_grotesk = join(src, "grotesk.woff2");
writeFileSync(lib.fonts.font_grotesk, "font-bytes");
// The owned, unbranded photo of the D1 fixture (done check 22): synthetic bytes in the isolated store only.
writeFileSync(lib.files.img_2, "owned-unbranded-photo-bytes");

const CANVAS = "c_s3b3b";
const sc = fixtureScope(CANVAS, "c_other");
const store = () => getStore(sc);
const deps = () => ({ defaultFontFile: null }) as never;
const H = { host: "127.0.0.1:5346" };
const page = (id: string, rev: number, file = "index.html") => readFileSync(join(makePath(id, `site/r${rev}`).abs, file), "utf8");

const SPEC = {
  title: "Studio",
  lang: "en",
  mode: "static" as const,
  palette: ["#101010", "#fafafa"],
  fontItemIds: [] as string[],
  header: { html: `<nav class="flex gap-4 bg-[#C2562B]"><a href="index" class="text-white">Home</a><a href="about" class="text-[#F5EDE3]">About</a></nav>` },
  footer: { html: `<p class="text-sm text-[#F5EDE3]/70">Made by Studio</p>` },
  pages: [
    {
      path: "index",
      title: "Home",
      sections: [
        { key: "hero", name: "Hero", html: `<section class="p-8 bg-[#1C1410]"><h1 class="font-serif text-5xl md:text-7xl leading-[1.05] max-w-3xl">Hello there</h1><p>Intro text</p><img src="stash:img_1#assets[0]" class="w-full" alt="Hero image"></section>` },
        { key: "work", name: "Work", html: `<h2 id="anchor-work" class="text-3xl">Work</h2><p>Work text</p>` },
        { key: "many", name: "Many", html: Array.from({ length: 300 }, (_, i) => `<p class="text-sm">Paragraph ${i} ${"y".repeat(80)}</p>`).join("") + `<h3 class="text-xl md:text-2xl">Last heading</h3>` },
      ],
    },
    { path: "about", title: "About", sections: [{ key: "team", name: "Team", html: `<h2 class="text-stone-900">Team</h2>` }] },
  ],
};

async function bound(spec: unknown = SPEC): Promise<{ id: string; doc: Doc; frame: string }> {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
  const id = new MakeStore(store()).ensure({ canvasId: CANVAS, frameId: frame, makeType: "site", title: "Studio" }).id;
  setFrameMake(doc, frame, id, LOCAL);
  lib.throwing = false;
  await buildSiteRev(sc, id, spec as never, { expectRev: 0, deps: deps() });
  return { id, doc, frame };
}

type Call = { path: string; method: string; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
function agent(doc: Doc, opts: { selected?: string[]; run?: string; during?: (c: Call) => void } = {}) {
  const calls: Call[] = [];
  const ctx: Ctx = {
    config: readConfig({
      STASH_API: "http://127.0.0.1:5346/api",
      STASH_SYNC: "ws://127.0.0.1:5347",
      STASH_AGENT_NAME: "chat",
      STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: CANVAS }),
      STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: opts.selected ?? [], itemIds: [] }),
      STASH_AGENT_RUN: opts.run ?? "r_" + "c".repeat(32),
    }),
    canvas: doc,
    budget: { generations: 0, removals: 0 },
    async api(path, init) {
      const c: Call = { path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(c);
      opts.during?.(c);
      const req = new Request("http://127.0.0.1:5346/api" + path, { method: c.method, headers: { ...H, ...(opts.run ? { "x-stash-agent-run": opts.run } : {}), ...(init?.body ? { "content-type": "application/json" } : {}) }, ...(init?.body ? { body: String(init.body) } : {}) });
      const m = /^\/makes\/([^/?]+)\/site(\/[a-z]+)?(\?.*)?$/.exec(path);
      if (!m) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      const rctx = { params: Promise.resolve({ makeId: m[1]! }) };
      if (!m[2] && c.method === "GET") return stateRoute.GET(req as never, rctx);
      if (m[2] === "/change") return changeRoute.POST(req as never, rctx);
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
const read = async (ctx: Ctx, frameId: string, filter: { page?: string; section?: string; stashId?: string } = {}): Promise<ReadOut> => out(await T.read_site(ctx, { frameId, ...filter }));
const routeRead = async (id: string, q: string) => stateRoute.GET(new Request(`http://127.0.0.1:5346/api/makes/${id}/site?${q}`, { headers: H }) as never, { params: Promise.resolve({ makeId: id }) });
const ids = (html: string, re: RegExp) => [...html.matchAll(re)].map((m) => m[1]!);
const snapshot = (id: string) => {
  const site = makePath(id, "site").abs;
  const files = (d: string): string[] => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)).map((f) => `${e.name}/${f}`) : [e.name])).sort() : []);
  return { make: JSON.stringify(new MakeStore(store()).get(id)), versions: JSON.stringify(siteState(id, store()).versions), files: files(site).map((f) => [f, readFileSync(join(site, f)).toString("base64")]) };
};

describe("S3b-3b done check 17: the detail read through the tool and the GET route", () => {
  it("page + stashId returns the exact record with classes, past the section cap; theme is on every tool result within 2 KB", async () => {
    const s = await bound();
    const { ctx } = agent(s.doc, { selected: [s.frame] });
    const [last] = ids(page(s.id, 1), /<h3[^>]*data-stash-id="([^"]+)"/g);
    const section = await read(ctx, s.frame, { page: "index", section: "many" });
    expect(section.truncated).toBe(true);
    expect(section.fragments.flatMap((f) => f.elements).some((e) => e.stashId === last)).toBe(false);
    const one = await read(ctx, s.frame, { page: "index", stashId: last });
    expect(one.truncated).toBe(false);
    expect(one.fragments).toEqual([{ page: "index", part: "section", key: "many", name: "Many", elements: [{ stashId: last, tag: "h3", text: "Last heading", href: null, alt: null, classes: "text-xl md:text-2xl" }] }]);
    for (const r of [section, one, await read(ctx, s.frame), await read(ctx, s.frame, { page: "about" })]) {
      expect(Buffer.byteLength(JSON.stringify(r.theme))).toBeLessThanOrEqual(SITE_READ_THEME_MAX_BYTES);
      expect(r.theme).toEqual(one.theme);
    }
    expect(one.theme).toEqual({
      palette: ["#101010", "#fafafa"],
      fonts: [],
      colors: [{ rgb: "#F5EDE3", count: 2 }, { rgb: "#1C1410", count: 1 }, { rgb: "#C2562B", count: 1 }],
      named: [
        // Equal counts sort by token.
        { token: "text-stone-900", count: 1, places: [{ page: "about", section: "team" }] },
        { token: "text-white", count: 1, places: [{ page: "index", section: "@header" }] },
      ],
    });
    // The GET route answers the same projection.
    const res = await routeRead(s.id, `view=read&page=index&stashId=${last}`);
    expect(res.status).toBe(200);
    const body = SiteReadThemedSchema.parse(await res.json());
    expect(body.fragments).toEqual(one.fragments);
    expect(body.theme).toEqual(one.theme);
  });

  it("an img shows its canonical source ref with its part, matching the base binding, with a throwing live resolver", async () => {
    const s = await bound();
    const { ctx } = agent(s.doc, { selected: [s.frame] });
    lib.throwing = true;
    lib.reads = 0;
    try {
      const hero = await read(ctx, s.frame, { page: "index", section: "hero" });
      const img = hero.fragments[0]!.elements.find((e) => e.tag === "img")!;
      expect(img).toMatchObject({ alt: "Hero image", media: "stash:img_1#assets[0]", classes: "w-full" });
      const prov = JSON.parse(page(s.id, 1, "provenance.json")) as { bindings: { media: Record<string, string | null> } };
      expect(Object.keys(prov.bindings.media)).toContain("img_1#assets[0]@image");
      // The root section is listed with its classes and removable:false.
      expect(hero.fragments[0]!.elements[0]).toMatchObject({ tag: "section", text: null, classes: "p-8 bg-[#1C1410]", removable: false });
      expect(img.resolved).toEqual({kind:"image",src:"media/"+prov.bindings.media["img_1#assets[0]@image"]});
      // Only public media addresses, no bindings, provenance, offsets or paths.
      const privateFields = structuredClone(hero);
      for (const frag of privateFields.fragments) for (const el of frag.elements) {
        if (el.resolved) el.resolved.src = "";
      }
      expect(JSON.stringify(privateFields)).not.toContain("media/");
      const text = JSON.stringify(hero);
      for (const bad of ["bindings", "provenance", dir, "\"file\"", "\"start\"", "\"end\"", "@image"]) expect(text).not.toContain(bad);
      expect(lib.reads).toBe(0);
    } finally {
      lib.throwing = false;
    }
  });

  it("refusals: stashId or section without page, both together, unknown or wrapper ids; the tool refuses before any fetch", async () => {
    const s = await bound();
    const before = snapshot(s.id);
    const [h1] = ids(page(s.id, 1), /<h1[^>]*data-stash-id="([^"]+)"/g);
    const [wrapper] = ids(page(s.id, 1), /<section data-stash-id="([^"]+)"[^>]*aria-label="Work"/g);
    expect(wrapper).toBeTruthy();
    const cases: [string, number, RegExp][] = [
      [`view=read&stashId=${h1}`, 400, /a stashId filter needs its page: pass page as well/],
      [`view=read&section=hero`, 400, /a section filter needs its page: pass page as well/],
      [`view=read&page=index&section=hero&stashId=${h1}`, 400, /section or stashId, not both/],
      [`view=read&page=index&stashId=s9zzz`, 404, /no element s9zzz/],
      [`view=read&page=about&stashId=${h1}`, 404, /no element/],
      [`view=read&page=index&stashId=${wrapper}`, 400, /generated wrapper/],
    ];
    for (const [q, status, msg] of cases) {
      const res = await routeRead(s.id, q);
      expect(res.status, q).toBe(status);
      expect((await res.json()).error, q).toMatch(msg);
    }
    const { ctx, calls } = agent(s.doc, { selected: [s.frame] });
    await expect(T.read_site(ctx, { frameId: s.frame, stashId: h1 })).rejects.toThrow(/stashId filter needs its page: pass page as well/);
    await expect(T.read_site(ctx, { frameId: s.frame, section: "hero" })).rejects.toThrow(/section filter needs its page: pass page as well/);
    await expect(T.read_site(ctx, { frameId: s.frame, page: "index", section: "hero", stashId: h1 })).rejects.toThrow(/section or stashId, not both/);
    expect(calls).toEqual([]);
    await expect(T.read_site(ctx, { frameId: s.frame, page: "index", stashId: "s9zzz" })).rejects.toThrow(/^read_site: no element s9zzz/);
    expect(snapshot(s.id)).toEqual(before);
  });

  it("a rebind of the frame during a detail read refuses and returns no content of either make", async () => {
    const s = await bound();
    const other = await bound({ ...SPEC, title: "Other" });
    const [h1] = ids(page(s.id, 1), /<h1[^>]*data-stash-id="([^"]+)"/g);
    const { ctx } = agent(s.doc, { selected: [s.frame], during: (c) => c.path.includes("view=read") && setFrameMake(s.doc, s.frame, other.id, LOCAL) });
    const err = await T.read_site(ctx, { frameId: s.frame, page: "index", stashId: h1 }).then(() => null, (e: Error) => e);
    expect(err!.message).toBe(`the site of frame ${s.frame} changed while it was read. Nothing was read.`);
    expect(err!.message).not.toMatch(/Hello|text-5xl|#C2562B/);
  });

  it("read and write agree through the real change route: a read token removed is accepted, added again is no_effect; the read media ref is no_effect; a header class op addressed on about changes every page", async () => {
    const s = await bound();
    const { ctx } = agent(s.doc, { selected: [s.frame] });
    const [h1] = ids(page(s.id, 1), /<h1[^>]*data-stash-id="([^"]+)"/g);
    const rec = (await read(ctx, s.frame, { page: "index", stashId: h1 })).fragments[0]!.elements[0]!;
    const img = (await read(ctx, s.frame, { page: "index", section: "hero" })).fragments[0]!.elements.find((e) => e.tag === "img")!;
    const before = snapshot(s.id);
    const change = (ops: unknown[], rev = 1) => T.change_site(ctx, { frameId: s.frame, expectRev: rev, ops: ops as never });
    await expect(change([{ op: "class", page: "index", stashId: h1, add: [rec.classes!.split(" ")[0]!] }])).rejects.toThrow(/operation 0: .*already present/);
    await expect(change([{ op: "media", page: "index", stashId: img.stashId, src: img.media! }])).rejects.toThrow(/operation 0: .*already uses that reference/);
    expect(snapshot(s.id)).toEqual(before);
    expect(ctx.budget.maker?.siteEdits).toBe(2);
    // Unqualified "bigger": every size utility of the read list replaced in one op, variants kept.
    const r2 = out(await change([{ op: "class", page: "index", stashId: h1, remove: ["text-5xl", "md:text-7xl"], add: ["text-6xl", "md:text-8xl"] }]));
    expect(r2.rev).toBe(2);
    const after = (await read(ctx, s.frame, { page: "index", stashId: h1 })).fragments[0]!.elements[0]!;
    expect(after.classes).toBe("font-serif leading-[1.05] max-w-3xl text-6xl md:text-8xl");
    // A header link read on the about page: one class op changes the nav link on every page.
    const header = (await read(ctx, s.frame, { page: "about", section: "@header" })).fragments[0]!;
    const home = header.elements.find((e) => e.text === "Home")!;
    expect(home.classes).toBe("text-white");
    const r3 = out(await change([{ op: "class", page: "about", stashId: home.stashId, remove: ["text-white"], add: ["text-[#F2E8CF]"] }], 2));
    expect(r3.rev).toBe(3);
    for (const f of ["index.html", "about.html"]) expect(page(s.id, 3, f)).toMatch(/class="text-\[#F2E8CF\]"[^>]*>Home</);
    const theme = (await read(ctx, s.frame)).theme;
    expect(theme.named.map((n) => n.token)).toEqual(["text-stone-900"]);
    expect(theme.colors).toContainEqual({ rgb: "#F2E8CF", count: 1 });
    expect(ctx.budget.maker?.siteEdits).toBe(4);
  });
});

describe("S3b-3b done check 17: the p1 fixture", () => {
  const P1 = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "s3b3b", "p1-spec.json"), "utf8"));

  it("a page read has no classes and stays within 20,000 UTF-8 bytes with the tool wrapper; theme lists p1's actual colours", async () => {
    const s = await bound(P1);
    const html = page(s.id, 1);
    // The archived p1 page this fixture's spec built: 94 stash-id elements and 3,363 characters of class text.
    expect(ids(html, /data-stash-id="([^"]+)"/g)).toHaveLength(94);
    expect(ids(html, /class="([^"]*)"/g).join("").length).toBe(3363);
    const { ctx } = agent(s.doc, { selected: [s.frame] });
    const raw = String(await T.read_site(ctx, { frameId: s.frame, page: "index" }));
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(SITE_READ_MAX_BYTES);
    const r = out(raw) as ReadOut;
    expect(r.truncated).toBe(false);
    expect(r.fragments.flatMap((f) => f.elements).some((e) => "classes" in e || "media" in e)).toBe(false);
    // The brief's measured p1 base: 59 hex uses of 8 distinct RGBs, 7 named white tokens, no palette tokens.
    expect(r.theme.colors).toHaveLength(8);
    expect(r.theme.colors.reduce((n, c) => n + c.count, 0)).toBe(59);
    expect(r.theme.named.filter((n) => /white/.test(n.token)).reduce((n, c) => n + c.count, 0)).toBe(7);
    expect(r.theme.truncated).toBeUndefined();
    expect(r.theme.palette).toEqual(P1.palette);
    expect(JSON.stringify(r.theme)).not.toMatch(/"token":"[^"]*-p\d/);
  });
});

/** A rev equals a clean render of its provenance spec and bindings, with a resolver that never answers. */
async function expectFullRender(id: string, rev: number) {
  const dirRev = makePath(id, `site/r${rev}`).abs;
  const prov = JSON.parse(readFileSync(join(dirRev, "provenance.json"), "utf8")) as { spec: never; bindings?: never };
  expect(new MakeStore(store()).get(id)!.spec).toEqual(prov.spec);
  const outDir = mkdtempSync(join(tmpdir(), "s3b3b-render-"));
  const norm = (html: string) => {
    const seen = new Map<string, string>();
    return html.replace(/data-stash-id="([^"]+)"/g, (_m, v: string) => `data-stash-id="${seen.get(v) ?? (seen.set(v, `n${seen.size}`), `n${seen.size - 1}`)}"`);
  };
  try {
    await buildSite({ spec: prov.spec, outDir, mediaDir: makePath(id, "site/media").abs, resolveMedia: () => null, fonts: [], defaultFont: null, tailwindDir: siteTailwindDir(), bindings: prov.bindings } as never);
    for (const f of readdirSync(dirRev).filter((x) => x.endsWith(".html"))) expect(norm(readFileSync(join(outDir, f), "utf8")), f).toBe(norm(page(id, rev, f)));
    expect(readFileSync(join(outDir, "styles.css"), "utf8")).toBe(readFileSync(join(dirRev, "styles.css"), "utf8"));
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}
const imgSrc = (html: string, stashId: string) => new RegExp(`<img[^>]*data-stash-id="${stashId}"[^>]*>`).exec(html)?.[0] ?? "";
const mediaBytes = (id: string, tag: string) => {
  const src = /src="(media\/[^"]+)"/.exec(tag)?.[1];
  expect(src, tag).toBeTruthy();
  // Revs share the make's media directory (site/media); the rev's page names the file it uses.
  return readFileSync(join(makePath(id, "site").abs, src!), "utf8");
};

describe("S3b-3b done check 22 (engine and route part): the D1 owned-photo fixture", () => {
  const D1 = {
    ...SPEC,
    pages: [
      { path: "index", title: "Home", sections: [
        { key: "hero", name: "Hero", html: `<section class="p-8"><h1 class="text-5xl">Hello there</h1><p>Intro text</p></section>` },
        { key: "work", name: "Work", html: `<h2 class="text-3xl">Work</h2><p>Work text</p><img src="stash:img_1#assets[0]" class="w-full" alt="Work sample">` },
      ] },
      SPEC.pages[1]!,
    ],
  };

  it("detail read, then one section op makes a two-column hero with the owned photo; earlier copy and alt edits stay", async () => {
    const s = await bound(D1);
    const { ctx } = agent(s.doc, { selected: [s.frame] });
    const work = (await read(ctx, s.frame, { page: "index", section: "work" })).fragments[0]!;
    const p = work.elements.find((e) => e.text === "Work text")!;
    const img = work.elements.find((e) => e.tag === "img")!;
    expect(img.media).toBe("stash:img_1#assets[0]");
    // Prior edits on another section: copy and alt.
    out(await T.change_site(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "text", page: "index", stashId: p.stashId, text: "Edited work text" }, { op: "attr", page: "index", stashId: img.stashId, name: "alt", value: "Edited alt" }] }));
    const hero = (await read(ctx, s.frame, { page: "index", section: "hero" })).fragments[0]!;
    expect(hero.elements.map((e) => e.classes)).toContain("text-5xl");
    const html = `<section class="grid grid-cols-1 md:grid-cols-2 gap-8 p-8"><div><h1 class="text-5xl">Hello there</h1><p>Intro text</p></div><img src="stash:img_2#assets[0]" class="w-full h-full object-cover" alt="Studio photo"></section>`;
    const r3 = out(await T.change_site(ctx, { frameId: s.frame, expectRev: 2, ops: [{ op: "section", key: "hero", html }] }));
    expect(r3.rev).toBe(3);
    const after = page(s.id, 3);
    const photo = /<img[^>]*alt="Studio photo"[^>]*>/.exec(after)?.[0] ?? "";
    expect(photo).toMatch(/class="w-full h-full object-cover"/);
    expect(mediaBytes(s.id, photo)).toBe("owned-unbranded-photo-bytes");
    expect(after).toMatch(/class="grid grid-cols-1 md:grid-cols-2 gap-8 p-8"/);
    expect(readFileSync(join(makePath(s.id, "site/r3").abs, "styles.css"), "utf8")).toMatch(/grid-template-columns:\s*repeat\(2,/);
    expect(after).toContain("Edited work text");
    expect(after).toMatch(/alt="Edited alt"/);
    const read3 = (await read(ctx, s.frame, { page: "index", section: "hero" })).fragments[0]!;
    expect(read3.elements.find((e) => e.tag === "img")!.media).toBe("stash:img_2#assets[0]");
    await expectFullRender(s.id, 3);
  });

  it("a fixture starting with the synthetic ref: one media op swaps in the owned photo; same id, alt and other bytes; one rev", async () => {
    const s = await bound(D1);
    const { ctx } = agent(s.doc, { selected: [s.frame] });
    const img = (await read(ctx, s.frame, { page: "index", section: "work" })).fragments[0]!.elements.find((e) => e.tag === "img")!;
    const before = page(s.id, 1);
    const tag1 = imgSrc(before, img.stashId);
    expect(mediaBytes(s.id, tag1)).toBe("image-bytes-1");
    const r2 = out(await T.change_site(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "media", page: "index", stashId: img.stashId, src: "stash:img_2#assets[0]" }] }));
    expect(r2.rev).toBe(2);
    expect(siteState(s.id, store()).versions.map((v) => v.rev)).toEqual([2, 1]);
    const after = page(s.id, 2);
    const tag2 = imgSrc(after, img.stashId);
    expect(tag2).toMatch(/alt="Work sample"/);
    expect(mediaBytes(s.id, tag2)).toBe("owned-unbranded-photo-bytes");
    // Every byte but the image's src stays.
    const blank = (h: string) => h.replace(/src="media\/[^"]+"/g, 'src=""');
    expect(blank(after)).toBe(blank(before));
    const prov = JSON.parse(page(s.id, 2, "provenance.json")) as { bindings: { media: Record<string, string | null> } };
    expect(Object.keys(prov.bindings.media)).toContain("img_2#assets[0]@image");
    expect((await read(ctx, s.frame, { page: "index", stashId: img.stashId })).fragments[0]!.elements[0]!.media).toBe("stash:img_2#assets[0]");
    await expectFullRender(s.id, 2);
  });
});

describe("S3b-3b done check 19 through the real change route: a reference palette and a granted font", () => {
  const RUN = "r_" + "b3".repeat(16);
  const grant = (sources: string[]) =>
    agentGlobals().runs.set(RUN, { runId: RUN, scope: `canvas:${CANVAS}`, agentName: "chat", conversationId: "c", storeScope: sc, allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(sources), push: () => undefined } as never);

  it("every theme colour in one recolor plus a fonts op lands as one rev; the next read's colours are the new ones; without the grant it refuses", async () => {
    const s = await bound();
    const { ctx } = agent(s.doc, { selected: [s.frame], run: RUN });
    const to = ["#0B1D2A", "#E8F1F2", "#F29E4C"];
    try {
      // A live run that may not use the font yet: reads work, the change is refused.
      grant([]);
      const r1 = await read(ctx, s.frame);
      expect(r1.theme.colors.map((c) => c.rgb)).toHaveLength(to.length);
      const recolor = r1.theme.colors.map((c, i) => ({ from: c.rgb, to: to[i]! }));
      const ops = [{ op: "palette" as const, recolor }, { op: "fonts" as const, itemIds: ["font_grotesk"] }];
      const before = snapshot(s.id);
      await expect(T.change_site(ctx, { frameId: s.frame, expectRev: r1.rev, ops })).rejects.toThrow(/may use only items .*; not allowed: font_grotesk \[code source_not_found\]$/);
      expect(snapshot(s.id)).toEqual(before);
      expect(ctx.budget.maker?.siteEdits).toBe(1);
      grant(["font_grotesk"]);
      const r2 = out(await T.change_site(ctx, { frameId: s.frame, expectRev: r1.rev, ops }));
      expect(r2.rev).toBe(2);
      expect(siteState(s.id, store()).versions.map((v) => v.rev)).toEqual([2, 1]);
      const after = await read(ctx, s.frame);
      expect(after.theme.colors.map((c) => c.rgb).sort()).toEqual(to.map((x) => x.toUpperCase()).sort());
      expect(after.theme.colors.map((c) => c.count)).toEqual(r1.theme.colors.map((c) => c.count));
      expect(after.theme.fonts).toEqual([{ itemId: "font_grotesk", role: "display" }]);
      expect(ctx.budget.maker?.siteEdits).toBe(2);
      await expectFullRender(s.id, 2);
    } finally {
      agentGlobals().runs.delete(RUN);
    }
  });

  it("the size example in the tool text: adding text-6xl beside text-5xl refuses class_conflict", async () => {
    const s = await bound();
    const { ctx } = agent(s.doc, { selected: [s.frame] });
    const [h1] = ids(page(s.id, 1), /<h1[^>]*data-stash-id="([^"]+)"/g);
    const before = snapshot(s.id);
    const res = await changeRoute.POST(
      new Request(`http://127.0.0.1:5346/api/makes/${s.id}/site/change`, { method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify({ expectRev: 1, ops: [{ op: "class", page: "index", stashId: h1, add: ["text-6xl"] }] }) }) as never,
      { params: Promise.resolve({ makeId: s.id }) },
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "class_conflict", opIndex: 0 });
    expect(snapshot(s.id)).toEqual(before);
    await expect(T.change_site(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "class", page: "index", stashId: h1!, add: ["text-6xl"] }] })).rejects.toThrow(/operation 0: .*conflicts with "text-5xl"/);
  });
});

describe("review fix batch: exact read and theme inventory through the GET route and the tool", () => {
  const cjk = (n: number, from = 0x4e00) => Array.from({ length: n }, (_, i) => String.fromCodePoint(from + (i % 2000))).join("");

  it("B1: an exact read of the last of 24 multibyte sections returns its element through GET and the tool", async () => {
    const sections = Array.from({ length: 24 }, (_, i) => ({ key: `s${i}`, name: cjk(80, 0x4e00 + i * 80), html: i === 23 ? `<h1 class="text-5xl">${cjk(5000)}</h1>` : `<p>x</p>` }));
    const s = await bound({ ...SPEC, header: undefined, footer: undefined, palette: ["#101010"], pages: [{ path: "index", title: "Home", sections }] });
    const h1 = ids(page(s.id, 1), /<h1 data-stash-id="([^"]+)"/g)[0]!;
    const res = await routeRead(s.id, `view=read&page=index&stashId=${h1}`);
    expect(res.status).toBe(200);
    const body = SiteReadThemedSchema.parse(await res.json());
    expect(body.truncated).toBeUndefined();
    expect(body.fragments[0]!.elements).toEqual([{ stashId: h1, tag: "h1", text: cjk(5000), href: null, alt: null, classes: "text-5xl" }]);
    expect(body.pages[0]!.sectionsOmitted).toBeGreaterThan(0);
    const { ctx } = agent(s.doc, { selected: [s.frame] });
    const r = await read(ctx, s.frame, { page: "index", stashId: h1 });
    expect(r.truncated).toBe(false);
    expect(r.fragments[0]!.elements).toEqual(body.fragments[0]!.elements);
  });

  it("B2: the theme reports only compiled colours, and mapping every reported colour succeeds in one change", async () => {
    const s = await bound({ ...SPEC, header: undefined, footer: undefined, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<h1 class="text-[#123456]/bogus bg-[#ABCDEF] text-white/bogus">Hello</h1>` }] }] });
    const { ctx } = agent(s.doc, { selected: [s.frame] });
    const { theme } = await read(ctx, s.frame);
    expect(theme.colors).toEqual([{ rgb: "#ABCDEF", count: 1 }]);
    expect(theme.named).toEqual([]);
    const recolor = theme.colors.filter((c) => !c.unverified).map((c) => ({ from: c.rgb, to: "#112233" }));
    out(await T.change_site(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "palette", recolor }] }));
    expect(page(s.id, 2)).toContain("bg-[#112233]");
  });

  it("V3: a well-formed stylesheet that differs from the verified base (or a missing one) verifies no colour and no named token", async () => {
    const s = await bound({ ...SPEC, header: undefined, footer: undefined, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<h1 class="bg-[#ABCDEF] text-white">Hello</h1>` }] }] });
    const cssPath = join(makePath(s.id, "site/r1").abs, "styles.css");
    const good = readFileSync(cssPath, "utf8");
    const theme = async () => SiteReadThemedSchema.parse(await (await routeRead(s.id, "view=read")).json()).theme;
    expect((await theme()).colors).toEqual([{ rgb: "#ABCDEF", count: 1 }]);
    expect((await theme()).named.map((n) => n.token)).toEqual(["text-white"]);
    writeFileSync(cssPath, good.replace("#ABCDEF", "#ABCDEE"));
    expect(await theme()).toMatchObject({ colors: [{ rgb: "#ABCDEF", count: 1, unverified: true }], named: [] });
    rmSync(cssPath);
    expect(await theme()).toMatchObject({ colors: [{ rgb: "#ABCDEF", count: 1, unverified: true }], named: [] });
  });
});
