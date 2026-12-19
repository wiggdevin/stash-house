// @vitest-environment node
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { tempStore } from "../../agent/server/helpers";
import { fixtureScope } from "../../fixture-store";
import { BASE, H, initLibrary, jsonBody, jsonInit, liveRun, routeCtx } from "./server-helpers";

const dir = tempStore("site-pages");
initLibrary(dir);
const { buildUserItem, commitMakeVersion, getIdentityStore, getStore, MakeStore, makePath } = await import("@stash/data");
const { createCanvasDoc, createFrame, setFrameMake } = await import("@stash/doc");
const { TOOL_HANDLERS, UNTRUSTED_PREFIX } = await import("@stash/agent/tools");
const { readConfig } = await import("@stash/agent/config");
const state = await import("@/app/api/makes/[makeId]/site/route");
const build = await import("@/app/api/makes/[makeId]/site/build/route");
const section = await import("@/app/api/makes/[makeId]/site/section/route");
const versions = await import("@/app/api/makes/[makeId]/site/versions/route");
const exp = await import("@/app/api/makes/[makeId]/site/export/route");
const { agentGlobals } = await import("@/agent-server/state");
const { buildSiteRev } = await import("@/maker/site/service");
const { withMakeLock } = await import("@/maker/site/paths");

const getState = async (id: string) => jsonBody(await state.GET(new Request(`${BASE}/x`, { headers: H }), routeCtx(id)));
const base = { title: "Gym", lang: "en", mode: "static" as const, palette: ["#111111", "#fafafa"], fontItemIds: [] };
let n = 0;
const newMake = () => new MakeStore(getStore(fixtureScope("c_pages"))).ensure({ canvasId: "c_pages", frameId: `f_${++n}`, makeType: "site", title: "Gym" }).id;
const LEGACY = {
  ...base,
  pages: [
    { path: "index", title: "Home", sections: [{ key: "intro", name: "Intro", html: "<p>Home intro</p>" }, { key: "solo", name: "Solo", html: "<p>Solo</p>" }] },
    { path: "about", title: "About", sections: [{ key: "intro", name: "Intro", html: "<p>About intro</p>" }] },
  ],
};

describe("site pages, key uniqueness, canonical spec, and shared header media", () => {
  let legacy = "";
  beforeAll(async () => {
    legacy = newMake();
    await buildSiteRev(fixtureScope(), legacy, LEGACY as never, { expectRev: 0 });
  });

  it("allows legacy repeated keys to rebuild/restore/export unchanged, while refusing changed/new duplicates and section collisions", async () => {
    const s = await getState(legacy);
    expect((await build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: s.spec, expectRev: 1 })), routeCtx(legacy))).status).toBe(200);
    expect((await versions.POST(new Request(`${BASE}/x`, jsonInit({ rev: 2, restoreRev: 1 })), routeCtx(legacy))).status).toBe(200);
    expect((await jsonBody(await exp.POST(new Request(`${BASE}/x`, jsonInit({})), routeCtx(legacy)))).files).toEqual(expect.arrayContaining(["index.html", "about.html"]));

    const changed = await build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: { ...s.spec, title: "Gym 2" }, expectRev: 3 })), routeCtx(legacy));
    expect(changed.status).toBe(422);
    expect((await jsonBody(changed)).error).toBe('key "intro" is used on page "index" and page "about"; every section key must be unique in the site');

    const dupSec = await section.POST(new Request(`${BASE}/x`, jsonInit({ rev: 3, key: "intro", html: "<p>New</p>" })), routeCtx(legacy));
    expect(dupSec.status).toBe(409);
    expect((await jsonBody(dupSec)).error).toMatch(/key "intro" is used by 2 sections \(pages "index", "about"\)/);
    expect((await section.POST(new Request(`${BASE}/x`, jsonInit({ rev: 3, key: "solo", html: "<p>Solo two</p>" })), routeCtx(legacy))).status).toBe(200);

    // Repeated paths and same-page duplicate keys refuse before media auth
    const m = newMake();
    const run = "r_" + "7".repeat(32);
    agentGlobals().runs.set(run, liveRun(run, "canvas:c_pages") as never);
    try {
      const img = `<img src="stash:not-allowed" alt="x">`;
      const r1 = await build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: { ...base, pages: [{ path: "index", title: "A", sections: [{ key: "a", name: "A", html: img }] }, { path: "index", title: "B", sections: [{ key: "b", name: "B", html: "<p>b</p>" }] }] }, expectRev: 0 }, { "x-stash-agent-run": run })), routeCtx(m));
      expect(r1.status).toBe(422);
      expect((await jsonBody(r1)).error).toContain('path "index" is used by two pages');
      const r2 = await build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: { ...base, pages: [{ path: "index", title: "A", sections: [{ key: "a", name: "A", html: img }, { key: "a", name: "A2", html: "<p>x</p>" }] }] }, expectRev: 0 }, { "x-stash-agent-run": run })), routeCtx(m));
      expect(r2.status).toBe(422);
      expect((await jsonBody(r2)).error).toContain('key "a" is used twice on page "index"');
    } finally { agentGlobals().runs.delete(run); }

    // Stored-spec exemption binds to its revision across lock races and wrong expectRev
    const m2 = newMake();
    await buildSiteRev(fixtureScope(), m2, LEGACY as never, { expectRev: 0 });
    const s2 = await getState(m2);
    expect((await build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: s2.spec, expectRev: 2 })), routeCtx(m2))).status).toBe(409);
    const newer = { ...LEGACY, pages: [{ path: "index", title: "Home", sections: [{ key: "only", name: "Only", html: "<p>Newer</p>" }] }] };
    let again!: Promise<Response>;
    await withMakeLock(m2, async () => {
      again = build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: s2.spec })), routeCtx(m2));
      await new Promise((r) => setTimeout(r, 150));
      commitMakeVersion(getStore(fixtureScope("c_pages")), {
        makeId: m2, expectRev: 1, kind: "build", patch: { spec: newer as never },
        json: (rev) => ({ rev, kind: "build", createdAt: new Date().toISOString(), note: "Built 1 page", pages: [{ path: "index", title: "Home", file: "index.html" }], bytes: 1, fromRev: null, warnings: [], source: "spec" }),
      });
    });
    expect((await again).status).toBe(409);
    expect((await getState(m2)).spec.pages[0].sections[0].key).toBe("only");
  });

  it("canonicalizes first page to index across spec/provenance/restore/export and enforces 40k cap after link rewrite", async () => {
    const HOME_CONTACT = {
      ...base,
      pages: [
        { path: "home", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<section id="anchor-top"><h1>Hi</h1><a href="contact#anchor-form">Write</a></section>` }] },
        { path: "contact", title: "Contact", sections: [{ key: "form", name: "Form", html: `<section id="anchor-form"><a href="home#anchor-top">Back</a></section>` }] },
      ],
      header: { html: `<header><nav><a href="home">Home</a><a href="contact">Contact</a></nav></header>` },
    };
    const m = newMake();
    const out = await jsonBody(await build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: HOME_CONTACT, expectRev: 0 })), routeCtx(m)));
    expect(out.state.spec.pages.map((p: { path: string }) => p.path)).toEqual(["index", "contact"]);
    expect(out.state.spec.header.html).toBe(`<header><nav><a href="index">Home</a><a href="contact">Contact</a></nav></header>`);
    expect(out.state.spec.pages[1].sections[0].html).toContain(`href="index#anchor-top"`);
    expect(JSON.parse(readFileSync(join(makePath(m, "site/r1").abs, "provenance.json"), "utf8")).spec).toEqual(out.state.spec);
    expect(readFileSync(join(makePath(m, "site/r1").abs, "contact.html"), "utf8")).toMatch(/href="contact\.html" aria-current="page">Contact<\/a>/);
    expect((await section.POST(new Request(`${BASE}/x`, jsonInit({ rev: 1, key: "form", html: `<section id="anchor-form"><p>New form</p><a href="index#anchor-top">Top</a></section>` })), routeCtx(m))).status).toBe(200);
    expect((await jsonBody(await versions.POST(new Request(`${BASE}/x`, jsonInit({ rev: 2, restoreRev: 1 })), routeCtx(m)))).state.spec.pages[0].path).toBe("index");
    const ex = await jsonBody(await exp.POST(new Request(`${BASE}/x`, jsonInit({})), routeCtx(m)));
    expect(ex.files).toEqual(expect.arrayContaining(["index.html", "contact.html"]));
    expect(ex.files).not.toContain("home.html");

    // 40,000 char cap after rewriting href="a" -> href="index" (+4 chars)
    const pad = (html: string, len: number) => html.replace("</p>", `${"x".repeat(len - html.length)}</p>`);
    const mk = (secHtml: string, header?: string) => ({
      ...base,
      pages: [{ path: "a", title: "Home", sections: [{ key: "hero", name: "Hero", html: secHtml }] }, { path: "b", title: "B", sections: [{ key: "bee", name: "Bee", html: "<p>b</p>" }] }],
      ...(header ? { header: { html: header } } : {}),
    });
    const mOver = newMake();
    const rSec = await build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: mk(pad(`<p><a href="a">Home</a></p>`, 40_000)), expectRev: 0 })), routeCtx(mOver));
    expect(rSec.status).toBe(422);
    expect((await jsonBody(rSec)).error).toBe('section "Hero" on page "a" is longer than 40000 characters once its links to "a" point at "index"; shorten it');
    expect(existsSync(makePath(mOver, "site/r1").abs)).toBe(false);
    const rHdr = await build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: mk("<p>hi</p>", pad(`<header><p><a href="a">Home</a></p></header>`, 40_000)), expectRev: 0 })), routeCtx(newMake()));
    expect(rHdr.status).toBe(422);
    expect((await jsonBody(rHdr)).error).toBe('the shared header is longer than 40000 characters once its links to "a" point at "index"; shorten it');
    const mFit = newMake();
    expect((await build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: mk(pad(`<p><a href="a">Home</a></p>`, 39_996)), expectRev: 0 })), routeCtx(mFit))).status).toBe(200);
    expect((await getState(mFit)).spec.pages[0].sections[0].html).toHaveLength(40_000);
  });

  it("authorizes shared header media through the real route and builds multi-page sites via build_site tool", async () => {
    const store = getStore(fixtureScope("c_pages"));
    const storeDir = join(process.env.STASH_STORE_MEDIA!, "workspaces", "personal");
    mkdirSync(join(storeDir, "uploads"), { recursive: true });
    const put = (ch: string) => {
      const p = `uploads/u_${ch.repeat(32)}.png`;
      writeFileSync(join(storeDir, p), Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
      getIdentityStore().db.prepare("INSERT INTO uploads VALUES (?,?,?,?,?,?,?,?)").run(store.scope.workspaceId, p, p, store.scope.userId, "image", statSync(join(storeDir, p)).size, new Date().toISOString(), "ready");
      return store.putItem(buildUserItem({ kind: "image", title: `Logo ${ch}`, payload: { media: { root: "store", path: p }, width: 10, height: 10 } })).id;
    };
    const ok = put("a"), bad = put("b");
    const hdrSpec = (id: string) => ({ ...base, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<p>Hi</p>" }] }], header: { html: `<header><img src="stash:${id}" alt="Logo"></header>` } });
    const run = "r_" + "6".repeat(32);
    agentGlobals().runs.set(run, liveRun(run, "canvas:c_pages", [ok]) as never);
    try {
      expect((await build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: hdrSpec(bad), expectRev: 0 }, { "x-stash-agent-run": run })), routeCtx(newMake()))).status).toBe(403);
      const m = newMake();
      expect((await build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: hdrSpec(ok), expectRev: 0 }, { "x-stash-agent-run": run })), routeCtx(m))).status).toBe(200);
      const srcMatch = /src="(media\/m-[0-9a-f]{16}\.png)"/.exec(readFileSync(join(makePath(m, "site/r1").abs, "index.html"), "utf8"))?.[1];
      expect(readdirSync(makePath(m, "site/media").abs)).toContain(srcMatch!.slice("media/".length));
      expect(new MakeStore(store).get(m)!.madeFrom).toEqual(expect.arrayContaining([expect.objectContaining({ itemId: ok, role: "media" })]));
    } finally { agentGlobals().runs.delete(run); }

    // build_site tool end-to-end with header + footer
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Gym", x: 0, y: 0 }, "local-user");
    const m2 = new MakeStore(store).ensure({ canvasId: "c_pages", frameId: frame, makeType: "site", title: "Gym" }).id;
    setFrameMake(doc, frame, m2, "local-user");
    const run2 = "r_" + "9".repeat(32);
    agentGlobals().runs.set(run2, liveRun(run2, "canvas:c_pages") as never);
    const tctx = {
      config: readConfig({ STASH_API: `${BASE}/api`, STASH_SYNC: "ws://127.0.0.1:5347", STASH_AGENT_NAME: "chat", STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "c_pages" }), STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [frame], itemIds: [] }), STASH_AGENT_RUN: run2 }),
      canvas: doc, budget: { generations: 0, removals: 0 },
      async api(path: string, init?: RequestInit) {
        const m = /^\/makes\/([^/]+)\/site(\/build)?$/.exec(path);
        if (!m) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
        return m[2] ? build.POST(new Request(`${BASE}/x`, { method: "POST", headers: { ...H, "content-type": "application/json", "x-stash-agent-run": run2 }, body: String(init!.body) }), routeCtx(m[1]!)) : state.GET(new Request(`${BASE}/x`, { headers: H }), routeCtx(m[1]!));
      },
    };
    try {
      const raw = await TOOL_HANDLERS.build_site(tctx as never, {
        title: "Gym", frameId: frame,
        pages: [
          { path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<section id="anchor-top"><h1>Gym</h1></section>` }] },
          { path: "programs", title: "Programs", sections: [{ key: "plans", name: "Plans", html: `<section><a href="index#anchor-top">Top</a></section>` }] },
        ],
        header: { html: `<header><nav><a href="index">Home</a><a href="programs">Programs</a></nav></header>` },
        footer: { html: `<footer><p>Gym footer</p></footer>` },
      } as never);
      const out = JSON.parse(String(raw).slice(UNTRUSTED_PREFIX.length + 1));
      expect(out.pages.map((p: { path: string; sections: unknown }) => [p.path, p.sections])).toEqual([["index", [{ key: "hero", name: "Hero" }]], ["programs", [{ key: "plans", name: "Plans" }]]]);
      const programs = readFileSync(join(makePath(m2, `site/r${out.rev}`).abs, "programs.html"), "utf8");
      expect(programs).toContain("Gym footer");
      expect(programs).toMatch(/href="programs\.html" aria-current="page"/);
    } finally { agentGlobals().runs.delete(run2); }
  });
});
