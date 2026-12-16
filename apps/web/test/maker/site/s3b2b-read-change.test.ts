// @vitest-environment node
/**
 * S3b-2b done checks 7, 12 and 18 end to end: the agent's read_site and change_site handlers (the registered
 * TOOL_HANDLERS) against the real site GET and batch routes, on isolated fixture data. The library resolver is a spy,
 * as in s3b1-fixes. Every refused or read-only call is checked against the full on-disk snapshot.
 */
import { fixtureScope } from "../../fixture-store";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tempStore } from "../../agent/server/helpers";

const lib = vi.hoisted(() => ({ files: {} as Record<string, string> }));
vi.mock("@/maker/site/resolve", async (orig) => {
  const { readFileSync: read } = await import("node:fs");
  return {
    ...(await orig<object>()),
    resolveSiteMedia: (ref: { itemId: string }) => {
      const f = lib.files[ref.itemId];
      return f ? { file: f, bytes: read(f).length } : null;
    },
    resolveSiteFonts: (ids: readonly string[]) => ({ fonts: ids.map((itemId) => ({ itemId, family: "Testa", files: [] })), warnings: [] }),
  };
});

const dir = tempStore("site-s3b2b");
mkdirSync(join(dir, "library"));
writeFileSync(join(dir, "library", "library.json"), JSON.stringify({ version: 1, generated: "2026-12-09", boards: [], items: [] }));
process.env.STASH_DATA_HOME = join(dir, "library");
const { commitMakeVersion, getStore, MakeStore, makePath } = await import("@stash/data");
const { createCanvasDoc, createFrame, getFrame, listFrames, LOCAL, setFrameMake, setLocked, showSitePages } = await import("@stash/doc");
const { SITE_READ_MAX_BYTES, SiteReadSchema, SiteReadThemedSchema } = await import("@stash/schema");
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

const src = join(dir, "src");
mkdirSync(src, { recursive: true });
lib.files.img_1 = join(src, "img1.jpg");
writeFileSync(lib.files.img_1, "image-bytes-1");

const CANVAS = "c_s3b2b";
const sc = fixtureScope(CANVAS, "c_other");
const store = () => getStore(sc);
const deps = () => ({ defaultFontFile: null }) as never;
const H = { host: "127.0.0.1:5346" };
const page = (id: string, rev: number, file = "index.html") => readFileSync(join(makePath(id, `site/r${rev}`).abs, file), "utf8");

const nav = `<nav class="flex gap-4"><a href="index">Home</a><a href="about">About</a></nav>`;
const SPEC = {
  title: "Studio",
  lang: "en",
  mode: "static" as const,
  palette: ["#101010", "#fafafa"],
  fontItemIds: [] as string[],
  header: { html: nav },
  footer: { html: `<p class="text-sm">Made by Studio</p>` },
  pages: [
    {
      path: "index",
      title: "Home",
      sections: [
        { key: "hero", name: "Hero", html: `<section class="p-8"><h1 class="text-5xl">Hello there</h1><p>Intro text</p><img src="stash:img_1" class="w-full" alt="Hero image"></section>` },
        { key: "work", name: "Work", html: `<h2 id="anchor-work" class="text-3xl">Work</h2><p>Work text</p><a href="https://example.com/">Elsewhere</a>` },
        { key: "quote", name: "Quote", html: `<blockquote><p>A quote</p></blockquote>` },
      ],
    },
    { path: "about", title: "About", sections: [{ key: "team", name: "Team", html: `<h2>Team</h2><p>We are a team.</p>` }] },
  ],
};
type Spec = typeof SPEC;

/** A site frame on a fresh canvas doc, its make bound to it, built at rev 1 (or left at rev 0). */
async function bound(spec: unknown = SPEC, opts: { build?: boolean } = {}): Promise<{ id: string; doc: Doc; frame: string }> {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
  const id = new MakeStore(store()).ensure({ canvasId: CANVAS, frameId: frame, makeType: "site", title: "Studio" }).id;
  setFrameMake(doc, frame, id, LOCAL);
  if (opts.build !== false) await buildSiteRev(sc, id, spec as never, { expectRev: 0, deps: deps() });
  return { id, doc, frame };
}

/** A make loaded from a branch-point fixture (s3b1-legacy), bound to a frame of a fresh doc. */
async function boundLegacy(name: string): Promise<{ id: string; doc: Doc; frame: string }> {
  const root = join(import.meta.dirname, "fixtures", "s3b1-legacy", name);
  const fixture = JSON.parse(readFileSync(join(root, "make.json"), "utf8"));
  const versions = JSON.parse(readFileSync(join(root, "versions.json"), "utf8")) as { rev: number; kind: string; json: unknown }[];
  const b = await bound(SPEC, { build: false });
  versions.forEach((v, i) =>
    commitMakeVersion(store(), { makeId: b.id, expectRev: v.rev - 1, kind: v.kind, json: () => v.json, patch: { spec: i === versions.length - 1 ? fixture.spec : (fixture.specs[i] ?? fixture.spec), madeFrom: fixture.madeFrom } }),
  );
  cpSync(join(root, "site"), makePath(b.id, "site").abs, { recursive: true });
  return b;
}

type Call = { path: string; method: string; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
/**
 * The agent's context: its api() goes to the real route handlers. `during(c)` runs while a request is in flight,
 * before the route answers (a peer that changes the canvas meanwhile).
 */
function agent(doc: Doc, opts: { selected?: string[]; canvasId?: string; run?: string; during?: (c: Call) => void } = {}) {
  const calls: Call[] = [];
  const context = { surface: "canvas", selectedNodeIds: opts.selected ?? [], itemIds: [] };
  const ctx: Ctx = {
    config: readConfig({
      STASH_API: "http://127.0.0.1:5346/api",
      STASH_SYNC: "ws://127.0.0.1:5347",
      STASH_AGENT_NAME: "chat",
      STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: opts.canvasId ?? CANVAS }),
      STASH_AGENT_CONTEXT: JSON.stringify(context),
      STASH_AGENT_RUN: opts.run ?? "r_" + "c".repeat(32),
    }),
    canvas: doc,
    budget: { generations: 0, removals: 0 },
    async api(path, init) {
      const c: Call = { path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(c);
      opts.during?.(c);
      const url = "http://127.0.0.1:5346/api" + path;
      const headers = { ...H, ...(opts.run ? { "x-stash-agent-run": opts.run } : {}), ...(init?.body ? { "content-type": "application/json" } : {}) };
      const req = new Request(url, { method: c.method, headers, ...(init?.body ? { body: String(init.body) } : {}) });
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
type ReadOut = import("@stash/schema").SiteRead & { truncated: boolean; note?: string };
const read = async (ctx: Ctx, frameId: string, filter: { page?: string; section?: string } = {}): Promise<ReadOut> => out(await T.read_site(ctx, { frameId, ...filter }));
/** A rev's pages with stash-id values numbered by first use, so a full build and a targeted write compare. */
const norm = (html: string) => {
  const seen = new Map<string, string>();
  return html.replace(/data-stash-id="([^"]+)"/g, (_m, v: string) => `data-stash-id="${seen.get(v) ?? (seen.set(v, `n${seen.size}`), `n${seen.size - 1}`)}"`);
};
/** S3b-2b rule [2a, 2b]: a rev equals a clean full render of its stored spec and bindings: the same page set, each page (stash ids normalised) and styles.css. */
async function expectFullRender(id: string, rev: number) {
  const dirRev = makePath(id, `site/r${rev}`).abs;
  const prov = JSON.parse(readFileSync(join(dirRev, "provenance.json"), "utf8")) as { spec: never; bindings?: never };
  // The raw stored make.spec is the spec this rev records (last batch, W7): never a stale one beside matching files.
  const make = new MakeStore(store()).get(id)!;
  expect(make.rev, `${id} r${rev} is the make's rev`).toBe(rev);
  expect(make.spec, `${id} r${rev} make.spec equals provenance.spec`).toEqual(prov.spec);
  const outDir = mkdtempSync(join(tmpdir(), "s3b2b-render-"));
  try {
    // Never asks the library: every ref the rev uses is bound.
    const res = await buildSite({ spec: prov.spec, outDir, mediaDir: makePath(id, "site/media").abs, resolveMedia: () => null, fonts: [], defaultFont: null, tailwindDir: siteTailwindDir(), bindings: prov.bindings } as never);
    const htmlIn = (d: string) => readdirSync(d).filter((f) => f.endsWith(".html")).sort();
    expect(res.pages.map((p: { file: string }) => p.file).sort(), `${id} r${rev} page set`).toEqual(htmlIn(dirRev));
    expect(htmlIn(outDir), `${id} r${rev} rendered page set`).toEqual(htmlIn(dirRev));
    for (const f of htmlIn(dirRev)) expect(norm(readFileSync(join(outDir, f), "utf8")), `${id} r${rev} ${f}`).toBe(norm(page(id, rev, f)));
    expect(readFileSync(join(outDir, "styles.css"), "utf8"), `${id} r${rev} styles.css`).toBe(readFileSync(join(dirRev, "styles.css"), "utf8"));
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

/**
 * Review WARN 7: the one way this file calls change_site. An accepted call's rev must equal a clean full render; a
 * refused call must leave the full snapshot of every make as it was. Each test states its exact counts (`tally`), and
 * a spy on the handler proves no call went around this helper.
 */
let tally = { accepted: 0, refused: 0 };
const handlerCalls = vi.spyOn(T, "change_site");
beforeEach(() => {
  tally = { accepted: 0, refused: 0 };
  handlerCalls.mockClear();
});
afterEach(() => expect(handlerCalls.mock.calls.length, "change_site calls that went around changeSite").toBe(tally.accepted + tally.refused));
type ChangeInput = Parameters<typeof T.change_site>[1];
async function changeSite(ctx: Ctx, input: ChangeInput): Promise<string> {
  const before = new MakeStore(store()).list().map((m) => [m.id, snapshot(m.id)] as const);
  let raw: string;
  try {
    raw = String(await T.change_site(ctx, input));
  } catch (e) {
    for (const [id, snap] of before) expect(snapshot(id), `a refused change_site left make ${id} as it was`).toEqual(snap);
    tally.refused++;
    throw e;
  }
  const res = out(raw) as { makeId: string; rev: number };
  await expectFullRender(res.makeId, res.rev);
  tally.accepted++;
  return raw;
}
const change = async (ctx: Ctx, frameId: string, expectRev: number, ops: import("@stash/schema").SiteWriteOp[]) => out(await changeSite(ctx, { frameId, expectRev, ops }));
const el = (r: ReadOut, pagePath: string, text: string) => {
  const e = r.fragments.filter((f) => f.page === pagePath).flatMap((f) => f.elements).find((x) => x.text === text);
  if (!e) throw new Error(`no element "${text}" on ${pagePath}`);
  return e;
};

/** Everything a read or a refused write must leave as it was: rev, versions, spec, provenance, files, media. */
const snapshot = (id: string) => {
  const site = makePath(id, "site").abs;
  const files = (d: string): string[] => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)).map((f) => `${e.name}/${f}`) : [e.name])).sort() : []);
  return {
    make: JSON.stringify(new MakeStore(store()).get(id)),
    versions: JSON.stringify(siteState(id, store()).versions),
    files: files(site).map((f) => [f, readFileSync(join(site, f)).toString("base64")]),
  };
};

describe("S3b-2b done check 7: read_site", () => {
  it("7: the bound frame's make only, matching the stored spec after an edit; strict projection; read writes nothing", async () => {
    const a = await bound();
    const b = await bound({ ...SPEC, title: "Other site" });
    const { ctx, calls } = agent(a.doc, { selected: [a.frame] });
    const first = await read(ctx, a.frame);
    expect(first).toMatchObject({ makeId: a.id, rev: 1, title: "Studio", truncated: false });
    expect(first.note).toBeUndefined();
    // Only a's make was asked for; b's id appears nowhere.
    expect(calls.every((c) => c.path.startsWith(`/makes/${a.id}/`))).toBe(true);
    expect(JSON.stringify(first)).not.toContain(b.id);
    expect(first.pages).toEqual([
      { path: "index", title: "Home", sections: [{ key: "hero", name: "Hero" }, { key: "work", name: "Work" }, { key: "quote", name: "Quote" }] },
      { path: "about", title: "About", sections: [{ key: "team", name: "Team" }] },
    ]);
    expect(first.fragments.map((f) => `${f.page}:${f.part}:${f.key ?? ""}`)).toEqual([
      "index:header:", "index:section:hero", "index:section:work", "index:section:quote", "index:footer:",
      "about:header:", "about:section:team", "about:footer:",
    ]);
    // Element records: text for text-only leaves, href only on links, alt only on images.
    expect(el(first, "index", "Elsewhere")).toMatchObject({ tag: "a", href: "https://example.com/", alt: null });
    const img = first.fragments.find((f) => f.key === "hero")!.elements.find((e) => e.tag === "img")!;
    expect(img).toMatchObject({ text: null, href: null, alt: "Hero image" });
    expect(first.fragments.find((f) => f.key === "quote")!.elements.find((e) => e.tag === "blockquote")).toMatchObject({ text: null });

    // A result-directed text change edits the intended element, then the read matches the stored spec.
    const target = el(first, "index", "Work text");
    const done = await change(ctx, a.frame, 1, [{ op: "text", page: "index", stashId: target.stashId, text: "Work, rewritten" }]);
    expect(done).toMatchObject({ makeId: a.id, rev: 2 });
    expect(page(a.id, 2)).toContain(`data-stash-id="${target.stashId}">Work, rewritten</p>`);
    const after = await read(ctx, a.frame);
    expect(after.rev).toBe(2);
    expect(el(after, "index", "Work, rewritten").stashId).toBe(target.stashId);
    const stored = new MakeStore(store()).get(a.id)!.spec as Spec;
    expect(stored.pages[0]!.sections[1]!.html).toContain("<p>Work, rewritten</p>");

    // Reading leaves versions, files and media unchanged; it creates no frame or make.
    const before = snapshot(a.id);
    const frames = listFrames(a.doc).length;
    const makes = new MakeStore(store()).list().length;
    await read(ctx, a.frame);
    await read(ctx, a.frame, { page: "about" });
    expect(snapshot(a.id)).toEqual(before);
    expect(listFrames(a.doc)).toHaveLength(frames);
    expect(new MakeStore(store()).list()).toHaveLength(makes);

    // Strict: nothing but the projection's fields; no raw spec, HTML, offsets, bindings, paths or anchors.
    SiteReadThemedSchema.parse({ makeId: after.makeId, rev: after.rev, title: after.title, pages: after.pages, fragments: after.fragments, theme: after.theme });
    expect(Object.keys(after).sort()).toEqual(["fragments", "makeId", "pages", "rev", "theme", "title", "truncated"]);
    const privateFields = structuredClone(after);
    for (const frag of privateFields.fragments) for (const el of frag.elements) {
      if (el.resolved) el.resolved.src = "";
    }
    expect(JSON.stringify(privateFields)).not.toContain("media/");
    const text = JSON.stringify(after);
    for (const bad of ["anchor", "bindings", "provenance", "canvasId", "frameId", "lastExport", "<", dir, "\"file\"", "start", "\"html\""]) expect(text).not.toContain(bad);
    expect(tally).toEqual({ accepted: 1, refused: 0 });
  });

  it("7: emitted, sanitized text only; non-text elements round-trip into change_site as removable but not text-editable", async () => {
    const spec = { ...SPEC, header: undefined, footer: undefined, pages: [{ path: "index", title: "Home", sections: [
      { key: "a", name: "A", html: `<p onclick="x()">Safe &amp; sound</p><div><p>Inner</p></div><img src="stash:img_1" alt="An image">` },
      { key: "b", name: "B", html: `<p>Keep</p>` },
    ] }] };
    const s = await bound(spec);
    const { ctx } = agent(s.doc, { selected: [s.frame] });
    const r = await read(ctx, s.frame);
    expect(JSON.stringify(r)).not.toMatch(/onclick|x\(\)/);
    expect(el(r, "index", "Safe & sound").tag).toBe("p");
    const div = r.fragments[0]!.elements.find((e) => e.tag === "div")!;
    expect(div.text).toBeNull();
    // text null: a text op on it is refused (nested elements), remove_element of the same address works.
    await expect(changeSite(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "text", page: "index", stashId: div.stashId, text: "x" }] })).rejects.toThrow(/operation 0: .*nested elements/);
    // text non-null: the text op is accepted.
    const inner = el(r, "index", "Inner");
    const img = r.fragments[0]!.elements.find((e) => e.tag === "img")!;
    expect(img.text).toBeNull();
    const res = await change(ctx, s.frame, 1, [{ op: "text", page: "index", stashId: inner.stashId, text: "Inner 2" }, { op: "remove_element", page: "index", stashId: img.stashId }]);
    expect(res.rev).toBe(2);
    expect(page(s.id, 2)).toContain(`data-stash-id="${inner.stashId}">Inner 2</p>`);
    expect(page(s.id, 2)).not.toContain(`data-stash-id="${img.stashId}"`);
    expect(tally).toEqual({ accepted: 1, refused: 1 });
  });

  it("7: shared nav carries page-specific ids; an about-page header op from the read changes the nav on every page", async () => {
    const s = await bound();
    const { ctx } = agent(s.doc, { selected: [s.frame] });
    const r = await read(ctx, s.frame);
    const homeOnIndex = r.fragments.find((f) => f.page === "index" && f.part === "header")!.elements.find((e) => e.text === "Home")!;
    const homeOnAbout = r.fragments.find((f) => f.page === "about" && f.part === "header")!.elements.find((e) => e.text === "Home")!;
    expect(homeOnIndex.stashId).not.toBe(homeOnAbout.stashId);
    expect(page(s.id, 1, "about.html")).toContain(`data-stash-id="${homeOnAbout.stashId}"`);
    // The index page's id is not an address on the about page.
    await expect(changeSite(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "text", page: "about", stashId: homeOnIndex.stashId, text: "Start" }] })).rejects.toThrow(/operation 0:/);
    const res = await change(ctx, s.frame, 1, [{ op: "text", page: "about", stashId: homeOnAbout.stashId, text: "Start" }]);
    expect(res.rev).toBe(2);
    for (const f of ["index.html", "about.html"]) expect(page(s.id, 2, f)).toMatch(/>Start<\/a>/);
    const again = await read(ctx, s.frame, { page: "index", section: "@header" });
    expect(again.fragments).toHaveLength(1);
    expect(again.fragments[0]!.elements.find((e) => e.stashId === homeOnIndex.stashId)!.text).toBe("Start");
    expect(tally).toEqual({ accepted: 1, refused: 1 });
  });

  it("7: dropped and repaired elements are not listed; new high ids after insertion and replacement are", async () => {
    const spec = { ...SPEC, header: undefined, footer: undefined, pages: [{ path: "index", title: "Home", sections: [
      { key: "a", name: "A", html: `<img src="stash:missing" alt="gone"><p>Before</p><table><p>Moved</p></table><p>After</p>` },
      { key: "b", name: "B", html: `<p>Bee</p>` },
    ] }] };
    const s = await bound(spec);
    const { ctx } = agent(s.doc, { selected: [s.frame] });
    const r = await read(ctx, s.frame);
    const texts = r.fragments.flatMap((f) => f.elements.map((e) => e.text));
    expect(texts).toContain("Before");
    expect(texts).toContain("After");
    expect(texts).not.toContain("Moved");
    expect(r.fragments[0]!.elements.some((e) => e.tag === "img")).toBe(false);
    const maxId = (x: ReadOut) => Math.max(...x.fragments.flatMap((f) => f.elements.map((e) => parseInt(e.stashId.slice(1), 36))));
    const before = maxId(r);
    await change(ctx, s.frame, 1, [
      { op: "insert", page: "index", html: `<p>Fresh copy</p>`, name: "Fresh", position: { after: "a" } },
      { op: "section", key: "b", html: `<h3>Replaced</h3>` },
    ]);
    const r2 = await read(ctx, s.frame);
    const fresh = el(r2, "index", "Fresh copy");
    const replaced = el(r2, "index", "Replaced");
    expect(parseInt(fresh.stashId.slice(1), 36)).toBeGreaterThan(before);
    expect(parseInt(replaced.stashId.slice(1), 36)).toBeGreaterThan(before);
    await change(ctx, s.frame, 2, [{ op: "text", page: "index", stashId: fresh.stashId, text: "Fresher" }]);
    expect(page(s.id, 3)).toContain(`data-stash-id="${fresh.stashId}">Fresher</p>`);
    expect(tally).toEqual({ accepted: 2, refused: 0 });
  });

  it("7: an old edit rev is read through its lift without writing it; a restore that kept another spec is the named state", async () => {
    const old = await boundLegacy("old-edit");
    const { ctx } = agent(old.doc, { selected: [old.frame] });
    const before = snapshot(old.id);
    const r = await read(ctx, old.frame);
    expect(r.rev).toBe(2);
    expect(JSON.stringify(r)).toContain("Hello edited");
    // Lifted for this read only: spec, versions (no specSync mark) and files are unchanged.
    expect(snapshot(old.id)).toEqual(before);
    expect(siteState(old.id, store()).versions[0]!.specSync).toBeUndefined();
    // The lifted address works as a change_site address.
    const edited = r.fragments.flatMap((f) => f.elements).find((e) => e.text?.includes("Hello edited"))!;
    await change(ctx, old.frame, 2, [{ op: "text", page: "index", stashId: edited.stashId, text: "Hello again" }]);
    expect(page(old.id, 3)).toMatch(new RegExp(`data-stash-id="${edited.stashId}"[^>]*>Hello again<`));

    const kept = await boundLegacy("old-restore-no-spec");
    const k = agent(kept.doc, { selected: [kept.frame] });
    const keptBefore = snapshot(kept.id);
    await expect(T.read_site(k.ctx, { frameId: kept.frame })).rejects.toThrow(/read_site: This version cannot be edited in place/);
    expect(snapshot(kept.id)).toEqual(keptBefore);

    const fresh = await bound(SPEC, { build: false });
    const f = agent(fresh.doc, { selected: [fresh.frame] });
    await expect(T.read_site(f.ctx, { frameId: fresh.frame })).rejects.toThrow(/frame .* is not the unlocked own frame of a built site|has not been built yet/);
    expect(tally).toEqual({ accepted: 1, refused: 0 });
  });

  it("7: size: a high-node site, a huge section, multibyte and escaped text stay within the byte cap as whole records", async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ key: `s${i}`, name: `Section ${i}`, html: Array.from({ length: 40 }, (_, j) => `<p>Paragraph ${i}-${j} with some copy</p>`).join("") }));
    const big = await bound({ ...SPEC, header: undefined, footer: undefined, pages: [{ path: "index", title: "Home", sections: many }, { path: "about", title: "About", sections: [{ key: "team", name: "Team", html: "<p>Team</p>" }] }] });
    const { ctx } = agent(big.doc, { selected: [big.frame] });
    const r = await read(ctx, big.frame);
    expect(r.truncated).toBe(true);
    expect(r.note).toMatch(/read again narrowed to one page/);
    // Ordered prefix of whole records: pages first, then fragments in document order, the last one marked if cut.
    expect(r.pages.map((p) => p.path)).toEqual(["index", "about"]);
    const keys = r.fragments.map((f) => f.key);
    expect(keys).toEqual(many.slice(0, keys.length).map((s) => s.key));
    const last = r.fragments[r.fragments.length - 1]!;
    if (last.elements.length < 40) expect(last.incomplete).toBe(true);
    for (const f of r.fragments.slice(0, -1)) expect(f.elements).toHaveLength(40);
    // A matching filter returns that section complete.
    const one = await read(ctx, big.frame, { page: "index", section: "s15" });
    expect(one).toMatchObject({ truncated: false });
    expect(one.fragments).toHaveLength(1);
    expect(one.fragments[0]!.elements).toHaveLength(40);
    expect(one.pages.map((p) => p.path)).toEqual(["index"]);
    // Missing, cross-page and page-less filters refuse.
    await expect(T.read_site(ctx, { frameId: big.frame, page: "nope" })).rejects.toThrow(/no page "nope"/);
    await expect(T.read_site(ctx, { frameId: big.frame, page: "about", section: "s1" })).rejects.toThrow(/no section "s1" on page "about"/);
    await expect(T.read_site(ctx, { frameId: big.frame, section: "s1" })).rejects.toThrow(/needs its page/);
    await expect(T.read_site(ctx, { frameId: big.frame, page: "index", section: "@header" })).rejects.toThrow(/no section "@header"/);

    // Escape-heavy and multibyte copy: one 5,000-character quote run is ~10 KB of JSON; a 6,000-character leaf is clipped.
    const quotes = '"'.repeat(5000);
    const emoji = "\u{1F600}".repeat(1500) + "é".repeat(1000);
    const heavy = await bound({ ...SPEC, header: undefined, footer: undefined, pages: [{ path: "index", title: "Home", sections: [
      { key: "q", name: "Quotes", html: `<p>${"x".repeat(6000)}</p><p>${quotes}</p><p>${emoji}</p><p>tail</p>` },
      { key: "e", name: "Emoji", html: `<p>${emoji}</p>` },
    ] }] });
    const hc = agent(heavy.doc, { selected: [heavy.frame] });
    const raw = String(await T.read_site(hc.ctx, { frameId: heavy.frame }));
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(SITE_READ_MAX_BYTES);
    const h = out(raw) as ReadOut;
    expect(h.truncated).toBe(true);
    const els = h.fragments[0]!.elements;
    expect(els[0]).toMatchObject({ clipped: true, text: "x".repeat(5000) });
    expect(els[1]!.text).toBe(quotes);
    expect(els.length).toBeLessThan(4);
    expect(h.fragments[0]!.incomplete).toBe(true);
    // Multibyte copy (~8 KB of UTF-8 in 3,500 characters) round-trips whole through a narrowed read.
    const e = out(await T.read_site(hc.ctx, { frameId: heavy.frame, page: "index", section: "e" })) as ReadOut;
    expect(e.truncated).toBe(false);
    expect(e.fragments[0]!.elements.find((x) => x.tag === "p")!.text).toBe(emoji);
    expect(tally).toEqual({ accepted: 0, refused: 0 });
  });
});

describe("S3b-2b fix batch: the read projection's bound and its eligibility", () => {
  /** The route's own answer to `?view=read`, as the browser and the agent get it. */
  const routeRead = async (id: string, q = "view=read") =>
    stateRoute.GET(new Request(`http://127.0.0.1:5346/api/makes/${id}/site?${q}`, { headers: H }) as never, { params: Promise.resolve({ makeId: id }) });

  it("WARN 1: a 500-paragraph section: the route body is bounded where it is built, keeps whole records, and the tool text keeps the exact cap", async () => {
    const html = Array.from({ length: 500 }, (_, i) => `<p>Paragraph ${i}</p>`).join("");
    const s = await bound({ ...SPEC, header: undefined, footer: undefined, pages: [{ path: "index", title: "Home", sections: [{ key: "many", name: "Many", html }] }] });
    const res = await routeRead(s.id);
    expect(res.status).toBe(200);
    const body = await res.text();
    // The bound: retained records stop at SITE_READ_MAX_BYTES of JSON; the envelope (ids, title, pages, totals) adds under 1 KB.
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(SITE_READ_MAX_BYTES + 1024);
    const r = SiteReadSchema.parse(JSON.parse(body));
    expect(r).toMatchObject({ truncated: true, total: { fragments: 1, elements: 500 } });
    expect(r.fragments).toHaveLength(1);
    expect(r.fragments[0]!.incomplete).toBe(true);
    const els = r.fragments[0]!.elements;
    expect(els.length).toBeGreaterThan(100);
    expect(els.length).toBeLessThan(500);
    // Whole records, in document order, never a cut one.
    els.forEach((e, i) => expect(e).toMatchObject({ tag: "p", text: `Paragraph ${i}` }));
    // The tool text: within the exact cap (out() checks it), truncated, and the note counts the whole site.
    const { ctx } = agent(s.doc, { selected: [s.frame] });
    const t = await read(ctx, s.frame);
    expect(t.truncated).toBe(true);
    expect(t.note).toMatch(/ of 500 elements and 1 of 1 fragments shown/);
    expect(t.fragments[0]!.incomplete).toBe(true);
    expect(tally).toEqual({ accepted: 0, refused: 0 });
  });

  it("WARN 2: a non-leaf authored root is not listed; an editable root is listed as not removable; the writer agrees", async () => {
    const spec = { ...SPEC, header: { html: `<nav><a href="index">Home</a></nav>` }, footer: { html: `<p>Made by Studio</p>` }, pages: [{ path: "index", title: "Home", sections: [
      { key: "r", name: "Rooted", html: `<section><h2>Title</h2><p>Body</p></section>` },
      { key: "t", name: "Text root", html: `<section>Plain words</section>` },
      { key: "w", name: "Wrapped", html: `<h2>Two</h2><p>Roots</p>` },
    ] }] };
    const s = await bound(spec);
    const { ctx } = agent(s.doc, { selected: [s.frame] });
    const r = await read(ctx, s.frame);
    const frag = (part: string, key: string | null = null) => r.fragments.find((f) => f.part === part && f.key === key)!;
    // The section's own authored root: no text, no href or alt, and remove_element refuses it: not listed.
    expect(frag("section", "r").elements.map((e) => e.tag)).toEqual(["h2", "p"]);
    // An authored root whose text a text op can replace stays, marked as not removable.
    expect(frag("section", "t").elements).toEqual([expect.objectContaining({ tag: "section", text: "Plain words", removable: false })]);
    // Shared fragments sit inside their generated wrapper: their authored roots have a parent and stay removable.
    expect(frag("header").elements.map((e) => e.tag)).toEqual(["nav", "a"]);
    expect(frag("footer").elements.map((e) => e.tag)).toEqual(["p"]);
    for (const e of [...frag("section", "r").elements, ...frag("section", "w").elements, ...frag("header").elements, ...frag("footer").elements]) expect(e.removable).toBeUndefined();
    // The writer's answer matches the flag: the marked root refuses, a listed child is removed.
    const before = snapshot(s.id);
    await expect(changeSite(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "remove_element", page: "index", stashId: frag("section", "t").elements[0]!.stashId }] })).rejects.toThrow(/operation 0: remove the section instead of its authored root/);
    expect(snapshot(s.id)).toEqual(before);
    const res = await change(ctx, s.frame, 1, [{ op: "remove_element", page: "index", stashId: frag("section", "r").elements[1]!.stashId }]);
    expect(res.rev).toBe(2);
    expect(tally).toEqual({ accepted: 1, refused: 1 });
  });
});

describe("S3b-2b done check 7: authority of both tools", () => {
  const tools = ["read_site", "change_site"] as const;
  const call = (ctx: Ctx, tool: (typeof tools)[number], frameId: string) =>
    tool === "read_site" ? T.read_site(ctx, { frameId }) : changeSite(ctx, { frameId, expectRev: 1, ops: [{ op: "remove_section", key: "quote" }] });

  it("wrong canvas, wrong frame, page view, locked and foreign unselected frames refuse with no write and no site content", async () => {
    for (const tool of tools) {
      const s = await bound();
      const other = createFrame(s.doc, { makeType: "site", presetId: "site-desktop", x: 3000, y: 0 }, LOCAL);
      const [view] = showSitePages(s.doc, s.frame, [{ path: "about", title: "About" }], LOCAL);
      const before = snapshot(s.id);
      const cases: [string, ReturnType<typeof agent>, string][] = [
        ["wrong canvas", agent(s.doc, { selected: [s.frame], canvasId: "c_other" }), s.frame],
        ["wrong frame", agent(s.doc, { selected: [other] }), other],
        ["missing frame", agent(s.doc, { selected: ["nope"] }), "nope"],
        ["page view", agent(s.doc, { selected: [view!] }), view!],
        ["foreign unselected", agent(s.doc, { selected: [] }), s.frame],
      ];
      for (const [name, a, frameId] of cases) {
        const err = await call(a.ctx, tool, frameId).then(() => null, (e: Error) => e);
        expect(err, `${tool} ${name}`).toBeInstanceOf(Error);
        expect(err!.message, `${tool} ${name}`).not.toMatch(/Hello|Studio|hero|Work/);
        expect(a.calls.filter((c) => c.method === "POST" || c.path.includes("view=read")), `${tool} ${name}`).toEqual([]);
      }
      setLocked(s.doc, [s.frame], true, LOCAL);
      const locked = agent(s.doc, { selected: [s.frame] });
      await expect(call(locked.ctx, tool, s.frame)).rejects.toThrow(/not the unlocked own frame/);
      expect(locked.calls).toEqual([]);
      setLocked(s.doc, [s.frame], false, LOCAL);
      expect(snapshot(s.id)).toEqual(before);
      // The valid selected owner frame works.
      const ok = agent(s.doc, { selected: [s.frame] });
      expect(String(await call(ok.ctx, tool, s.frame))).toContain(s.id);
    }
    expect(tally).toEqual({ accepted: 1, refused: 6 });
  });

  it("a binding that changes during the identity lookup or the projection answer refuses; nothing is written or returned", async () => {
    for (const tool of tools) {
      const s = await bound();
      const before = snapshot(s.id);
      // During the state GET: the frame is locked by a peer.
      const a = agent(s.doc, { selected: [s.frame], during: (c) => c.method === "GET" && !c.path.includes("?") && setLocked(s.doc, [s.frame], true, LOCAL) });
      await expect(call(a.ctx, tool, s.frame)).rejects.toThrow(/not the unlocked own frame/);
      expect(a.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET /makes/${s.id}/site`]);
      setLocked(s.doc, [s.frame], false, LOCAL);
      expect(snapshot(s.id)).toEqual(before);
    }
    // During the projection answer: the frame gets another make. The read answers nothing of either make.
    const s = await bound();
    const other = await bound({ ...SPEC, title: "Other" });
    const a = agent(s.doc, { selected: [s.frame], during: (c) => c.path.includes("view=read") && setFrameMake(s.doc, s.frame, other.id, LOCAL) });
    const err = await T.read_site(a.ctx, { frameId: s.frame }).then(() => null, (e: Error) => e);
    expect(err!.message).toMatch(/changed while it was read\. Nothing was read\./);
    expect(err!.message).not.toContain(other.id);
    expect(getFrame(s.doc, s.frame)!.makeId).toBe(other.id);
    expect(tally).toEqual({ accepted: 0, refused: 1 });
  });
});

describe("S3b-2b done check 12: tool error text", () => {
  it("12: a batch whose third operation is refused names index 2 in the tool's error text; nothing is written", async () => {
    const s = await bound();
    const { ctx } = agent(s.doc, { selected: [s.frame] });
    const r = await read(ctx, s.frame);
    const before = snapshot(s.id);
    const err = await changeSite(ctx, { frameId: s.frame, expectRev: 1, ops: [
      { op: "text", page: "index", stashId: el(r, "index", "Intro text").stashId, text: "One" },
      { op: "insert", page: "index", html: "<p>Two</p>", position: { at: "end" } },
      { op: "remove_section", key: "no-such-key" },
    ] }).then(() => null, (e: Error) => e);
    expect(err!.message).toMatch(/^operation 2: /);
    expect(snapshot(s.id)).toEqual(before);
    // A stale batch names the current rev, not an operation.
    await change(ctx, s.frame, 1, [{ op: "text", page: "index", stashId: el(r, "index", "Intro text").stashId, text: "One" }]);
    const stale = await changeSite(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "remove_section", key: "quote" }] }).then(() => null, (e: Error) => e);
    expect(stale!.message).toMatch(/\(current rev 2\)$/);
    expect(stale!.message).not.toMatch(/operation \d/);
    expect(tally).toEqual({ accepted: 1, refused: 2 });
  });
});

describe("S3b-2b done check 18: budget and follow-up", () => {
  it("18: read spends no edit unit; a refused batch spends one; a body over 1 MiB is refused before the POST", async () => {
    const s = await bound();
    const { ctx, calls } = agent(s.doc, { selected: [s.frame] });
    await read(ctx, s.frame);
    await read(ctx, s.frame, { page: "about" });
    expect(ctx.budget.maker?.siteEdits ?? 0).toBe(0);
    await expect(changeSite(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "remove_section", key: "no-such-key" }] })).rejects.toThrow(/operation 0/);
    expect(ctx.budget.maker?.siteEdits).toBe(1);
    const posts = calls.filter((c) => c.method === "POST").length;
    const huge = "<p>" + "x".repeat(39_000) + "</p>";
    const ops = Array.from({ length: 30 }, () => ({ op: "insert" as const, page: "index", html: huge, position: { at: "end" as const } }));
    await expect(changeSite(ctx, { frameId: s.frame, expectRev: 1, ops })).rejects.toThrow(/at most 1048576 bytes \(1 MiB\)\. Nothing was changed\./);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(posts);
    expect(ctx.budget.maker?.siteEdits).toBe(2);
    expect(tally).toEqual({ accepted: 0, refused: 2 });
  });

  it("18: a batch with warnings is one POST and one rev; its result line records the make; a read's does not", async () => {
    const { summarize } = await import("@/agent-server/runner");
    const { lastMakeIdOf } = await import("@/agent-server/last-built");
    const { toolSummaryText } = await import("@/agent-ui/thread");
    const spec = { ...SPEC, header: { html: `<nav><a href="#anchor-work">Work</a></nav>` } };
    const s = await bound(spec);
    const { ctx, calls } = agent(s.doc, { selected: [s.frame] });
    const raw = String(await changeSite(ctx, { frameId: s.frame, expectRev: 1, ops: [{ op: "remove_section", key: "work" }] }));
    const res = out(raw);
    expect(res.rev).toBe(2);
    expect(res.warnings.join(" ")).toMatch(/anchor-work/);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(siteState(s.id, store()).rev).toBe(2);
    const changeLine = summarize("change_site", raw);
    // S4a-2 fix W5: the build and change summaries carry the warnings, before the make mark.
    const warned = `site rev 2; warnings: page "index": link #anchor-work has no target | page "about": link #anchor-work has no target`;
    expect(changeLine).toBe(`${warned}, make ${s.id}`);
    const readLine = summarize("read_site", String(await T.read_site(ctx, { frameId: s.frame })));
    expect(readLine).toMatch(/^read site rev 2: \d+ elements$/);
    const ev = (name: string, summary: string) => ({ type: "tool_result", name, ok: true, summary });
    const msg = (events: unknown[]) => ({ role: "assistant", events }) as never;
    expect(lastMakeIdOf([msg([ev("change_site", changeLine)])])).toBe(s.id);
    expect(lastMakeIdOf([msg([ev("read_site", readLine)])])).toBeNull();
    expect(lastMakeIdOf([msg([ev("change_site", changeLine), ev("read_site", readLine)])])).toBe(s.id);
    expect(toolSummaryText({ name: "change_site", summary: changeLine, error: undefined, items: undefined } as never)).toBe(warned);
    expect(tally).toEqual({ accepted: 1, refused: 0 });
  });

  it("18: a dead run header is refused by the read projection", async () => {
    const s = await bound();
    agentGlobals().runs.delete("r_" + "d".repeat(32));
    const { ctx } = agent(s.doc, { selected: [s.frame], run: "r_" + "d".repeat(32) });
    // The state GET passes without a liveness check (unchanged); the projection checks it.
    await expect(T.read_site(ctx, { frameId: s.frame })).rejects.toThrow(/read_site: this agent run is not live/);
    expect(tally).toEqual({ accepted: 0, refused: 0 });
  });
});
