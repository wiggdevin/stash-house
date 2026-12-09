// @vitest-environment node
/**
 * S3a-1 decisions 1-4, 6, 8 at the route: new input is checked (unique paths and keys) while a stored legacy spec
 * keeps building, the build stores one canonical spec, shared header media goes through run authorization, and the
 * agent tool reaches the real route with its header and footer.
 */
import { fixtureScope } from "../../fixture-store";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { tempStore } from "../../agent/server/helpers";

const dir = tempStore("site-pages");
// A fixture data home, so the route's media lookup works where the real library folder is absent (CI).
mkdirSync(join(dir, "library"));
writeFileSync(join(dir, "library", "library.json"), JSON.stringify({ version: 1, generated: "2026-12-09", boards: [], items: [] }));
process.env.STASH_DATA_HOME = join(dir, "library");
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

const BASE = "http://127.0.0.1:5346";
const H = { host: "127.0.0.1:5346" };
const json = (body: unknown, extra: Record<string, string> = {}) => ({ method: "POST", headers: { ...H, "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const ctx = (makeId: string) => ({ params: Promise.resolve({ makeId }) });
const body = async (res: Response) => (await res.json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const getState = async (id: string) => body(await state.GET(new Request(`${BASE}/x`, { headers: H }), ctx(id)));

const base = { title: "Gym", lang: "en", mode: "static" as const, palette: ["#111111", "#fafafa"], fontItemIds: [] };
let n = 0;
const newMake = () => new MakeStore(getStore(fixtureScope("c_pages"))).ensure({ canvasId: "c_pages", frameId: `f_${++n}`, makeType: "site", title: "Gym" }).id;

/** A stored spec from before S3a-1: key "intro" on two pages, no header, unique key "solo" too. */
const LEGACY = {
  ...base,
  pages: [
    { path: "index", title: "Home", sections: [{ key: "intro", name: "Intro", html: "<p>Home intro</p>" }, { key: "solo", name: "Solo", html: "<p>Solo</p>" }] },
    { path: "about", title: "About", sections: [{ key: "intro", name: "Intro", html: "<p>About intro</p>" }] },
  ],
};

describe("new input vs stored spec (decisions 1, 2, 4)", () => {
  let legacy = "";
  beforeAll(async () => {
    legacy = newMake();
    // Stored before the uniqueness rule (the service is not the input boundary).
    await buildSiteRev(fixtureScope(), legacy, LEGACY as never, { expectRev: 0 });
  });

  it("a stored spec with a repeated key and no header loads, builds again unchanged, restores and exports", async () => {
    const s = await getState(legacy);
    expect(s.rev).toBe(1);
    expect(s.spec.pages[0].sections[0].key).toBe("intro");
    // The frame bar's Build again sends the stored spec back as it is (controller.ts: source "spec", state.spec).
    const again = await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: s.spec, expectRev: 1 })), ctx(legacy));
    expect(again.status).toBe(200);
    expect((await body(again)).version.rev).toBe(2);
    const restore = await versions.POST(new Request(`${BASE}/x`, json({ rev: 2, restoreRev: 1 })), ctx(legacy));
    expect(restore.status).toBe(200);
    const out = await exp.POST(new Request(`${BASE}/x`, json({})), ctx(legacy));
    expect(out.status).toBe(200);
    expect((await body(out)).files).toEqual(expect.arrayContaining(["index.html", "about.html"]));
  });

  it("a changed spec with a repeated key is new input: refused naming the key and both pages, no revision", async () => {
    const s = await getState(legacy);
    const changed = { ...s.spec, title: "Gym 2" };
    const res = await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: changed, expectRev: s.rev })), ctx(legacy));
    expect(res.status).toBe(422);
    expect((await body(res)).error).toBe('key "intro" is used on page "index" and page "about"; every section key must be unique in the site');
    expect((await getState(legacy)).rev).toBe(s.rev);
  });

  it("refuses a repeated path and a key used twice on one page before any media is read", async () => {
    const m = newMake();
    const run = "r_" + "7".repeat(32);
    agentGlobals().runs.set(run, { runId: run, scope: "canvas:c_pages", agentName: "a", conversationId: "c", storeScope: fixtureScope(), allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), push: () => undefined });
    try {
      // An unauthorized media ref would be a 403: the 422 shows the input check ran first.
      const img = `<img src="stash:not-allowed" alt="x">`;
      const paths = { ...base, pages: [{ path: "index", title: "A", sections: [{ key: "a", name: "A", html: img }] }, { path: "index", title: "B", sections: [{ key: "b", name: "B", html: "<p>b</p>" }] }] };
      const r1 = await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: paths, expectRev: 0 }, { "x-stash-agent-run": run })), ctx(m));
      expect(r1.status).toBe(422);
      expect((await body(r1)).error).toContain('path "index" is used by two pages');
      const keys = { ...base, pages: [{ path: "index", title: "A", sections: [{ key: "a", name: "A", html: img }, { key: "a", name: "A2", html: "<p>x</p>" }] }] };
      const r2 = await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: keys, expectRev: 0 }, { "x-stash-agent-run": run })), ctx(m));
      expect(r2.status).toBe(422);
      expect((await body(r2)).error).toContain('key "a" is used twice on page "index"');
      expect((await getState(m)).rev).toBe(0);
    } finally {
      agentGlobals().runs.delete(run);
    }
  });

  it("a section rebuild of a repeated legacy key is refused naming both pages; a unique key in the same spec rebuilds", async () => {
    const rev = (await getState(legacy)).rev;
    const dup = await section.POST(new Request(`${BASE}/x`, json({ rev, key: "intro", html: "<p>New</p>" })), ctx(legacy));
    expect(dup.status).toBe(409);
    expect((await body(dup)).error).toMatch(/key "intro" is used by 2 sections \(pages "index", "about"\)/);
    expect((await getState(legacy)).rev).toBe(rev);
    const solo = await section.POST(new Request(`${BASE}/x`, json({ rev, key: "solo", html: "<p>Solo two</p>" })), ctx(legacy));
    expect(solo.status).toBe(200);
    expect(readFileSync(join(makePath(legacy, `site/r${rev + 1}`).abs, "index.html"), "utf8")).toContain("Solo two");
  });
});

describe("one canonical spec through the route (decision 3)", () => {
  const HOME_CONTACT = {
    ...base,
    pages: [
      { path: "home", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<section id="anchor-top"><h1>Hi</h1><a href="contact#anchor-form">Write</a></section>` }] },
      { path: "contact", title: "Contact", sections: [{ key: "form", name: "Form", html: `<section id="anchor-form"><a href="home#anchor-top">Back</a></section>` }] },
    ],
    header: { html: `<header><nav><a href="home">Home</a><a href="contact">Contact</a></nav></header>` },
  };

  it("export, stored spec, provenance, restore and a later section rebuild all use index", async () => {
    const m = newMake();
    const res = await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: HOME_CONTACT, expectRev: 0 })), ctx(m));
    expect(res.status).toBe(200);
    const out = await body(res);
    expect(out.version.warnings.filter((w: string) => /removed links|has no target/.test(w))).toEqual([]);
    expect(out.state.spec.pages.map((p: { path: string }) => p.path)).toEqual(["index", "contact"]);
    expect(out.state.spec.header.html).toBe(`<header><nav><a href="index">Home</a><a href="contact">Contact</a></nav></header>`);
    expect(out.state.spec.pages[1].sections[0].html).toContain(`href="index#anchor-top"`);
    const prov = JSON.parse(readFileSync(join(makePath(m, "site/r1").abs, "provenance.json"), "utf8"));
    expect(prov.spec).toEqual(out.state.spec);
    const contact = readFileSync(join(makePath(m, "site/r1").abs, "contact.html"), "utf8");
    expect(contact).toContain(`href="index.html#anchor-top"`);
    expect(contact).toMatch(/<a data-stash-id="s1\w+" href="contact.html" aria-current="page">Contact<\/a>/);
    // A later section rebuild by key on the second page.
    const rb = await section.POST(new Request(`${BASE}/x`, json({ rev: 1, key: "form", html: `<section id="anchor-form"><p>New form</p><a href="index#anchor-top">Top</a></section>` })), ctx(m));
    expect(rb.status).toBe(200);
    expect((await body(rb)).version.warnings.filter((w: string) => /removed links|has no target/.test(w))).toEqual([]);
    expect(readFileSync(join(makePath(m, "site/r2").abs, "contact.html"), "utf8")).toContain("New form");
    const restore = await versions.POST(new Request(`${BASE}/x`, json({ rev: 2, restoreRev: 1 })), ctx(m));
    expect((await body(restore)).state.spec.pages[0].path).toBe("index");
    const ex = await body(await exp.POST(new Request(`${BASE}/x`, json({})), ctx(m)));
    expect(ex.files).toEqual(expect.arrayContaining(["index.html", "contact.html"]));
    expect(ex.files).not.toContain("home.html");
  });
});

describe("shared header media and the tool-to-route path (decisions 6, 8)", () => {
  const headerSpec = (src: string) => ({ ...base, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<p>Hi</p>" }] }], header: { html: `<header><img src="stash:${src}" alt="Logo"></header>` } });

  it("checks header media against the run: an allowed image is built, an unauthorized one is refused", async () => {
    const run = "r_" + "8".repeat(32);
    agentGlobals().runs.set(run, { runId: run, scope: "canvas:c_pages", agentName: "a", conversationId: "c", storeScope: fixtureScope(), allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(["logo-ok"]), push: () => undefined });
    try {
      const refused = await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: headerSpec("logo-bad"), expectRev: 0 }, { "x-stash-agent-run": run })), ctx(newMake()));
      expect(refused.status).toBe(403);
      expect((await body(refused)).error).toMatch(/logo-bad/);
    } finally {
      agentGlobals().runs.delete(run);
    }
    const m = newMake();
    const img = join(dir, "logo.png");
    writeFileSync(img, Buffer.from("89504e470d0a1a0a", "hex"));
    const out = await buildSiteRev(fixtureScope(), m, headerSpec("logo-ok") as never, { expectRev: 0, deps: { resolveMedia: (r) => (r.itemId === "logo-ok" ? { file: img, bytes: 8 } : null) } });
    const html = readFileSync(join(makePath(m, `site/r${out.version.rev}`).abs, "index.html"), "utf8");
    expect(html).toMatch(/<header data-stash-id="s0\w+"><img data-stash-id="s0\w+" src="media\/m-[0-9a-f]{16}\.png" alt="Logo"><\/header>\n<main>/);
  });

  it("build_site sends header and footer through the real build route and returns pages with section keys", async () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Gym", x: 0, y: 0 }, "local-user");
    // The tool checks the make belongs to this frame on this canvas.
    const m2 = new MakeStore(getStore(fixtureScope("c_pages"))).ensure({ canvasId: "c_pages", frameId: frame, makeType: "site", title: "Gym" }).id;
    setFrameMake(doc, frame, m2, "local-user");
    const run = "r_" + "9".repeat(32);
    agentGlobals().runs.set(run, { runId: run, scope: "canvas:c_pages", agentName: "a", conversationId: "c", storeScope: fixtureScope(), allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), push: () => undefined });
    const tctx = {
      config: readConfig({
        STASH_API: `${BASE}/api`,
        STASH_SYNC: "ws://127.0.0.1:5347",
        STASH_AGENT_NAME: "chat",
        STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "c_pages" }),
        STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [frame], itemIds: [] }),
        STASH_AGENT_RUN: run,
      }),
      canvas: doc,
      budget: { generations: 0, removals: 0 },
      async api(path: string, init?: RequestInit) {
        const id = /^\/makes\/([^/]+)\/site(\/build)?$/.exec(path);
        if (!id) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
        if (!id[2]) return state.GET(new Request(`${BASE}/x`, { headers: H }), ctx(id[1]!));
        return build.POST(new Request(`${BASE}/x`, { method: "POST", headers: { ...H, "content-type": "application/json", "x-stash-agent-run": run }, body: String(init!.body) }), ctx(id[1]!));
      },
    };
    try {
      const raw = await TOOL_HANDLERS.build_site(tctx as never, {
        title: "Gym",
        frameId: frame,
        pages: [
          { path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<section id="anchor-top"><h1>Gym</h1></section>` }] },
          { path: "programs", title: "Programs", sections: [{ key: "plans", name: "Plans", html: `<section><a href="index#anchor-top">Top</a></section>` }] },
        ],
        header: { html: `<header><nav><a href="index">Home</a><a href="programs">Programs</a></nav></header>` },
        footer: { html: `<footer><p>Gym footer</p></footer>` },
      } as never);
      const out = JSON.parse(String(raw).slice(UNTRUSTED_PREFIX.length + 1));
      expect(out.pages.map((p: { path: string; sections: unknown }) => [p.path, p.sections])).toEqual([
        ["index", [{ key: "hero", name: "Hero" }]],
        ["programs", [{ key: "plans", name: "Plans" }]],
      ]);
      const programs = readFileSync(join(makePath(m2, `site/r${out.rev}`).abs, "programs.html"), "utf8");
      expect(programs).toMatch(/<header data-stash-id="s1\w+"><nav/);
      expect(programs).toContain("Gym footer");
      expect(programs).toMatch(/href="programs.html" aria-current="page"/);
    } finally {
      agentGlobals().runs.delete(run);
    }
  });
});

describe("fix batch: the canonical spec fits the stored spec limits (BLOCK 3)", () => {
  // Page "a" becomes "index": every href="a" grows by four characters.
  const LINK = `<a href="a">Home</a>`;
  const pad = (html: string, length: number) => html.replace("</p>", `${"x".repeat(length - html.length)}</p>`);
  const spec = (section: string, header?: string) => ({
    ...base,
    pages: [
      { path: "a", title: "Home", sections: [{ key: "hero", name: "Hero", html: section }] },
      { path: "b", title: "B", sections: [{ key: "bee", name: "Bee", html: "<p>b</p>" }] },
    ],
    ...(header ? { header: { html: header } } : {}),
  });

  it("refuses a section that the rewrite to index makes longer than the limit: clear message, no revision, no files", async () => {
    const m = newMake();
    const res = await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: spec(pad(`<p>${LINK}</p>`, 40_000)), expectRev: 0 })), ctx(m));
    expect(res.status).toBe(422);
    expect((await body(res)).error).toBe('section "Hero" on page "a" is longer than 40000 characters once its links to "a" point at "index"; shorten it');
    const s = await getState(m);
    expect(s.rev).toBe(0);
    expect(s.spec).toBeNull();
    expect(existsSync(makePath(m, "site/r1").abs)).toBe(false);
  });

  it("refuses a shared header the rewrite makes longer than the limit", async () => {
    const m = newMake();
    const header = pad(`<header><p>${LINK}</p></header>`.replace("</p></header>", "</p></header>"), 40_000);
    const res = await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: spec("<p>hi</p>", header), expectRev: 0 })), ctx(m));
    expect(res.status).toBe(422);
    expect((await body(res)).error).toBe('the shared header is longer than 40000 characters once its links to "a" point at "index"; shorten it');
    expect((await getState(m)).rev).toBe(0);
  });

  it("builds a section that is exactly at the limit after the rewrite, and stores a spec that parses", async () => {
    const m = newMake();
    const res = await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: spec(pad(`<p>${LINK}</p>`, 39_996)), expectRev: 0 })), ctx(m));
    expect(res.status).toBe(200);
    const s = await getState(m);
    expect(s.spec.pages[0].sections[0].html).toHaveLength(40_000);
  });
});

describe("fix batch: the stored-spec exemption is bound to its revision (BLOCK 4)", () => {
  it("a Build again of a legacy spec without expectRev that waits behind a newer write is refused, and the newer spec stays", async () => {
    const m = newMake();
    await buildSiteRev(fixtureScope(), m, LEGACY as never, { expectRev: 0 });
    const s = await getState(m);
    const newer = { ...LEGACY, pages: [{ path: "index", title: "Home", sections: [{ key: "only", name: "Only", html: "<p>Newer</p>" }] }] };
    let again: Promise<Response> | null = null;
    await withMakeLock(m, async () => {
      // The resubmit reads the make (rev 1, equal to the stored spec), then waits for the lock.
      again = build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: s.spec })), ctx(m));
      await new Promise((r) => setTimeout(r, 150));
      // Meanwhile another writer makes rev 2 with a new spec.
      commitMakeVersion(getStore(fixtureScope("c_pages")), {
        makeId: m,
        expectRev: 1,
        kind: "build",
        patch: { spec: newer as never },
        json: (rev) => ({ rev, kind: "build", createdAt: new Date().toISOString(), note: "Built 1 page", pages: [{ path: "index", title: "Home", file: "index.html" }], bytes: 1, fromRev: null, warnings: [], source: "spec" }),
      });
    });
    const res = await again!;
    expect(res.status).toBe(409);
    const after = await getState(m);
    expect(after.rev).toBe(2);
    expect(after.spec.pages[0].sections[0].key).toBe("only");
  });

  it("a Build again with an expectRev other than the revision the spec was compared at is refused", async () => {
    const m = newMake();
    await buildSiteRev(fixtureScope(), m, LEGACY as never, { expectRev: 0 });
    const s = await getState(m);
    const res = await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: s.spec, expectRev: 2 })), ctx(m));
    expect(res.status).toBe(409);
    expect((await getState(m)).rev).toBe(1);
  });
});

describe("fix batch: header media through the real route and run authorization (WARN)", () => {
  it("builds an authorized header image through the route, copies it and records it; refuses an unauthorized one", async () => {
    const store = getStore(fixtureScope("c_pages"));
    const storeDir = join(process.env.STASH_STORE_MEDIA!, "workspaces", "personal");
    mkdirSync(join(storeDir, "uploads"), { recursive: true });
    const put = (n: string) => {
      const path = `uploads/u_${n.repeat(32)}.png`;
      writeFileSync(join(storeDir, path), Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
      getIdentityStore().db.prepare("INSERT INTO uploads VALUES (?,?,?,?,?,?,?,?)").run(store.scope.workspaceId, path, path, store.scope.userId, "image", statSync(join(storeDir, path)).size, new Date().toISOString(), "ready");
      return store.putItem(buildUserItem({ kind: "image", title: `Logo ${n}`, payload: { media: { root: "store", path }, width: 10, height: 10 } })).id;
    };
    const ok = put("a");
    const bad = put("b");
    const spec = (id: string) => ({ ...base, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<p>Hi</p>" }] }], header: { html: `<header><img src="stash:${id}" alt="Logo"></header>` } });
    const run = "r_" + "6".repeat(32);
    agentGlobals().runs.set(run, { runId: run, scope: "canvas:c_pages", agentName: "a", conversationId: "c", storeScope: fixtureScope(), allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set([ok]), push: () => undefined });
    try {
      const refusedMake = newMake();
      const refused = await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: spec(bad), expectRev: 0 }, { "x-stash-agent-run": run })), ctx(refusedMake));
      expect(refused.status).toBe(403);
      expect((await getState(refusedMake)).rev).toBe(0);
      const m = newMake();
      const res = await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: spec(ok), expectRev: 0 }, { "x-stash-agent-run": run })), ctx(m));
      expect(res.status).toBe(200);
      const html = readFileSync(join(makePath(m, "site/r1").abs, "index.html"), "utf8");
      const src = /<header data-stash-id="s0\w+"><img data-stash-id="s0\w+" src="(media\/m-[0-9a-f]{16}\.png)" alt="Logo"><\/header>/.exec(html)?.[1];
      expect(src).toBeTruthy();
      expect(readdirSync(makePath(m, "site/media").abs)).toContain(src!.slice("media/".length));
      expect(new MakeStore(store).get(m)!.madeFrom).toEqual(expect.arrayContaining([expect.objectContaining({ itemId: ok, role: "media" })]));
      const prov = JSON.parse(readFileSync(join(makePath(m, "site/r1").abs, "provenance.json"), "utf8"));
      expect(prov.madeFrom).toEqual(expect.arrayContaining([expect.objectContaining({ itemId: ok, role: "media" })]));
    } finally {
      agentGlobals().runs.delete(run);
    }
  });
});
