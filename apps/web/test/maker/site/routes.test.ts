// @vitest-environment node
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SITE_SPEC_KEPT_WARNINGS } from "@stash/schema";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { tempStore } from "../../agent/server/helpers";
import { fixtureScope } from "../../fixture-store";
import { BASE, H, initLibrary, jsonBody, jsonInit, liveRun, routeCtx } from "./server-helpers";

const dir = tempStore("site-routes");
initLibrary(dir);
const { getStore, MakeStore, makePath } = await import("@stash/data");
const { ScrubEncodeError, SITE_PREVIEW_CSP, SELECTION_SCRIPT_HASH } = await import("@stash/maker/site");
const state = await import("@/app/api/makes/[makeId]/site/route");
const build = await import("@/app/api/makes/[makeId]/site/build/route");
const edit = await import("@/app/api/makes/[makeId]/site/edit/route");
const section = await import("@/app/api/makes/[makeId]/site/section/route");
const plan = await import("@/app/api/makes/[makeId]/site/plan/route");
const versions = await import("@/app/api/makes/[makeId]/site/versions/route");
const exp = await import("@/app/api/makes/[makeId]/site/export/route");
const preview = await import("@/app/makes/site/[makeId]/[rev]/[[...path]]/route");
const { agentGlobals } = await import("@/agent-server/state");
const { buildSiteRev, restoreSiteRev, SCRUB_FALLBACK_WARNING } = await import("@/maker/site/service");

const pctx = (makeId: string, rev: string, path?: string[]) => ({ params: Promise.resolve({ makeId, rev, path }) });
const SPEC = {
  title: "Field Notes", lang: "en", mode: "static" as const, palette: ["#151515", "#fdfdfd"], fontItemIds: [],
  pages: [
    {
      path: "index", title: "Home",
      sections: [
        { key: "hero", name: "Hero", html: `<h1 class="text-5xl font-semibold text-p2 bg-p1 p-[4cqw]">Field Notes</h1><p class="text-lg">A small studio.</p><a href="about">About</a>` },
        { key: "work", name: "Work", html: `<h2 class="text-3xl">Work</h2><p>Selected projects.</p>` },
        { key: "footer", name: "Footer", html: `<footer class="py-8"><p>Made in Stash</p></footer>` },
      ],
    },
    { path: "about", title: "About", sections: [{ key: "about", name: "About", html: `<p class="max-w-[40ch]">We make things.</p><script>alert(1)</script>` }] },
  ],
};

let makeId = "";
let other = "";
beforeAll(() => {
  const makes = new MakeStore(getStore(fixtureScope("c_site")));
  makeId = makes.ensure({ canvasId: "c_site", frameId: "f_site", makeType: "site", title: "Field Notes" }).id;
  other = makes.ensure({ canvasId: "c_site", frameId: "f_ad", makeType: "ad", title: "Ad" }).id;
});

describe("site routes: build, edit, section, restore, export, guards", () => {
  it("runs full lifecycle: empty -> build -> stale 409 -> edit -> section rebuild -> restore -> export", async () => {
    const empty = await state.GET(new Request(`${BASE}/api/makes/${makeId}/site`, { headers: H }), routeCtx(makeId));
    expect(await jsonBody(empty)).toMatchObject({ makeId, rev: 0, pages: [], versions: [], spec: null, lastExport: null });

    const b1 = await build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: SPEC, expectRev: 0 })), routeCtx(makeId));
    expect(b1.status).toBe(200);
    expect((await jsonBody(b1)).version).toMatchObject({ rev: 1, kind: "build", note: "Built 2 pages", fromRev: null });
    const rev1 = makePath(makeId, "site/r1").abs;
    const index1 = readFileSync(join(rev1, "index.html"), "utf8");
    expect(index1).toContain('href="about.html"');
    expect(readFileSync(join(rev1, "styles.css"), "utf8")).toContain("--color-p1: #151515");
    expect(readFileSync(join(rev1, "about.html"), "utf8")).not.toContain("script");
    expect(readdirSync(makePath(makeId, "site/media").abs).some((f) => f.endsWith(".woff2"))).toBe(true);

    expect((await build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: SPEC, expectRev: 0 })), routeCtx(makeId))).status).toBe(409);

    // Edit text + stale 409 + missing 404
    const h1 = /<h1 data-stash-id="(s\w+)"/.exec(index1)![1]!;
    const pWork = /<p data-stash-id="(s\w+)">Selected projects\.<\/p>/.exec(index1)![1]!;
    const e1 = await edit.POST(new Request(`${BASE}/x`, jsonInit({ rev: 1, edits: [{ op: "text", page: "index", stashId: h1, text: "Field <Notes> 2" }, { op: "text", page: "index", stashId: pWork, text: "Recent work." }] })), routeCtx(makeId));
    expect(e1.status).toBe(200);
    const index2 = readFileSync(join(makePath(makeId, "site/r2").abs, "index.html"), "utf8");
    expect(index2).toContain(">Field &lt;Notes&gt; 2</h1>");
    expect(readFileSync(join(rev1, "index.html"), "utf8")).toBe(index1);
    expect((await edit.POST(new Request(`${BASE}/x`, jsonInit({ rev: 1, edits: [{ op: "text", page: "index", stashId: h1, text: "x" }] })), routeCtx(makeId))).status).toBe(409);
    expect((await edit.POST(new Request(`${BASE}/x`, jsonInit({ rev: 2, edits: [{ op: "text", page: "index", stashId: "s0zzz", text: "x" }] })), routeCtx(makeId))).status).toBe(404);
    expect(existsSync(makePath(makeId, "site/r3").abs)).toBe(false);

    // Section rebuild keeps untouched sections & prior edit, then stale/missing checks
    const sec = await section.POST(new Request(`${BASE}/x`, jsonInit({ rev: 2, key: "hero", name: "Intro", html: `<section class="py-24"><h1 class="text-7xl tracking-tight">New hero</h1></section>` })), routeCtx(makeId));
    expect(sec.status).toBe(200);
    const secBody = await jsonBody(sec);
    expect(secBody.version).toMatchObject({ rev: 3, kind: "section", note: "Rebuilt section Intro" });
    expect(secBody.state.spec.pages[0].sections[1].html).toBe(`<h2 class="text-3xl">Work</h2><p>Recent work.</p>`);
    expect(readFileSync(join(makePath(makeId, "site/r3").abs, "styles.css"), "utf8")).toContain("tracking-tight");
    expect((await section.POST(new Request(`${BASE}/x`, jsonInit({ rev: 2, key: "hero", html: "<p>x</p>" })), routeCtx(makeId))).status).toBe(409);
    expect((await section.POST(new Request(`${BASE}/x`, jsonInit({ rev: 3, key: "nope", html: "<p>x</p>" })), routeCtx(makeId))).status).toBe(404);

    // Restore rev 1 & check provenance + export
    const r = await versions.POST(new Request(`${BASE}/x`, jsonInit({ rev: 3, restoreRev: 1 })), routeCtx(makeId));
    expect((await jsonBody(r)).version).toMatchObject({ rev: 4, kind: "restore", fromRev: 1 });
    expect(readFileSync(join(makePath(makeId, "site/r4").abs, "index.html"), "utf8")).toBe(index1);
    expect(JSON.parse(readFileSync(join(makePath(makeId, "site/r4").abs, "provenance.json"), "utf8"))).toEqual(JSON.parse(readFileSync(join(rev1, "provenance.json"), "utf8")));
    expect((await jsonBody(await versions.GET(new Request(`${BASE}/x`, { headers: H }), routeCtx(makeId)))).versions.map((v: { rev: number }) => v.rev)).toEqual([4, 3, 2, 1]);

    const ex = await jsonBody(await exp.POST(new Request(`${BASE}/x`, jsonInit({})), routeCtx(makeId)));
    expect(ex.rev).toBe(4);
    expect(ex.folder).toBe(makePath(makeId, "export/site-r4").abs);
    expect(ex.files).toEqual(expect.arrayContaining(["index.html", "about.html", "styles.css"]));
    expect(readFileSync(join(ex.folder, "index.html"), "utf8")).not.toContain("<script");
    expect((await jsonBody(await state.GET(new Request(`${BASE}/x`, { headers: H }), routeCtx(makeId)))).lastExport).toMatchObject({ rev: 4, folder: ex.folder });
  });

  it("enforces origin, content-type, validation, make lookup, and agent run guards", async () => {
    expect((await build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: SPEC }, { origin: "http://evil.example" })), routeCtx(makeId))).status).toBe(403);
    expect((await build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: { ...SPEC, pages: [] } })), routeCtx(makeId))).status).toBe(400);
    expect((await exp.POST(new Request(`${BASE}/x`, { method: "POST", headers: { ...H, "content-type": "text/plain" }, body: "hello" }), routeCtx(makeId))).status).toBe(415);
    expect((await state.GET(new Request(`${BASE}/x`, { headers: H }), routeCtx("m_" + "0".repeat(32)))).status).toBe(404);
    expect((await state.GET(new Request(`${BASE}/x`, { headers: H }), routeCtx("../etc"))).status).toBe(404);
    expect((await state.GET(new Request(`${BASE}/x`, { headers: H }), routeCtx(other))).status).toBe(400);

    const run = "r_" + "a".repeat(32);
    const withImg = { ...SPEC, pages: [{ ...SPEC.pages[0]!, sections: [{ name: "Pic", html: `<img src="stash:lib-item-1" alt="x">` }] }] };
    expect((await build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: withImg }, { "x-stash-agent-run": run })), routeCtx(makeId))).status).toBe(403);
    agentGlobals().runs.set(run, liveRun(run, "canvas:c_site", ["other"]) as never);
    try {
      const outside = await build.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: withImg }, { "x-stash-agent-run": run })), routeCtx(makeId));
      expect(outside.status).toBe(403);
      expect((await jsonBody(outside)).error).toMatch(/lib-item-1/);
    } finally { agentGlobals().runs.delete(run); }
  });

  it("plan route: etag concurrency, round-trip, and validation/agent refusal", async () => {
    const id = new MakeStore(getStore(fixtureScope("c_site"))).ensure({ canvasId: "c_site", frameId: "f_plan_tabs", makeType: "site", title: "Plan" }).id;
    const get = () => plan.GET(new Request(`${BASE}/x`, { headers: H }), routeCtx(id));
    const init = await get();
    const etag = init.headers.get("etag")!;
    expect(await jsonBody(init)).toEqual({ plan: { sections: [], palette: null, fontItemIds: [], mode: "static" } });
    const next = {
      sections: [{ key: "hero", type: "hero", name: "Hero", brief: "Big type", refs: [{ itemId: "savee-1", role: "background" }] }, { key: "work", type: "gallery", name: "Work", refs: [] }],
      palette: { itemId: "pal-1", title: "Ink", hexes: ["#111111", "#eeeeee"] }, fontItemIds: ["fonts-syne"],
    };
    expect((await plan.PUT(new Request(`${BASE}/x`, jsonInit(next, { "if-match": etag }, "PUT")), routeCtx(id))).status).toBe(200);
    expect((await plan.PUT(new Request(`${BASE}/x`, jsonInit({ sections: [] }, { "if-match": etag }, "PUT")), routeCtx(id))).status).toBe(409);
    const got = await jsonBody(await get());
    expect(got.plan.sections[1]).toEqual({ key: "work", type: "gallery", name: "Work", brief: "", refs: [] });
    expect((await plan.PUT(new Request(`${BASE}/x`, jsonInit({ sections: [{ key: "a", type: "hero", name: "A" }, { key: "a", type: "text", name: "B" }] }, {}, "PUT")), routeCtx(id))).status).toBe(400);
    expect((await plan.PUT(new Request(`${BASE}/x`, jsonInit({ sections: [{ key: "a", type: "blog", name: "A" }] }, {}, "PUT")), routeCtx(id))).status).toBe(400);
    expect((await plan.PUT(new Request(`${BASE}/x`, jsonInit({ sections: [] }, { "x-stash-agent-run": "run_1" }, "PUT")), routeCtx(id))).status).toBe(403);
  });
});

describe("site preview route, media dedupe, and restore edge cases", () => {
  const get = (rev: string, path?: string[], headers: Record<string, string> = H) =>
    preview.GET(new Request(`${BASE}/makes/site/${makeId}/${rev}/${(path ?? []).join("/")}`, { headers }), pctx(makeId, rev, path));

  it("serves pages with strict CSP/HEAD/redirect/remote-opaque/CSS/fonts and blocks traversal/foreign hosts", async () => {
    const res = await get("1", ["index.html"], { ...H, "sec-fetch-site": "cross-site", origin: "null" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(SITE_PREVIEW_CSP);
    expect(SITE_PREVIEW_CSP).toContain(`script-src '${SELECTION_SCRIPT_HASH}'`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.text()).toContain("stash-site-select");

    const bare = await get("1");
    expect([bare.status, bare.headers.get("location")]).toEqual([308, `/makes/site/${makeId}/1/index.html`]);
    const head = await preview.HEAD(new Request(`${BASE}/makes/site/${makeId}/1/index.html`, { method: "HEAD", headers: H }), pctx(makeId, "1", ["index.html"]));
    expect([head.status, await head.text()]).toEqual([200, ""]);

    const css = await get("1", ["styles.css"]);
    expect([css.headers.get("content-type"), css.headers.get("access-control-allow-origin")]).toEqual(["text/css; charset=utf-8", null]);
    const font = readdirSync(makePath(makeId, "site/media").abs).find((f) => f.endsWith(".woff2"))!;
    expect((await get("1", ["media", font])).headers.get("access-control-allow-origin")).toBe("*");

    const host = "team-host.example:5692";
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", "https://" + host);
    vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST", "team-host.example:5693");
    try {
      const opaque = { host, origin: "null", "sec-fetch-site": "cross-site" };
      expect((await get("1", ["index.html"], opaque)).status).toBe(200);
      expect((await get("1", ["styles.css"], opaque)).status).toBe(200);
      expect((await get("1", ["nope.html"], opaque)).status).toBe(404);
      expect((await get("1", ["index.html"], { ...opaque, host: "foreign.example" })).status).toBe(403);
    } finally { vi.unstubAllEnvs(); }

    writeFileSync(join(dir, "secret.html"), "secret");
    for (const [rev, path] of [["9", ["index.html"]], ["0", ["index.html"]], ["1x", ["index.html"]], ["1", ["..", "secret.html"]], ["1", ["media", ".."]], ["1", ["media", "x", "y"]], ["1", ["nope.html"]], ["1", ["index.js"]]] as [string, string[]][]) {
      expect((await get(rev, path)).status, `${rev}/${path.join("/")}`).toBe(404);
    }
    expect((await preview.GET(new Request(`${BASE}/x`, { headers: H }), pctx("m_" + "1".repeat(32), "1", ["index.html"]))).status).toBe(404);
    expect((await get("1", ["index.html"], { host: "evil.example" })).status).toBe(403);
  });

  it("copies resolved media once, keeps scrub-fallback warning on restore, and keeps null spec on legacy restore", async () => {
    const img = join(dir, "pic.png");
    writeFileSync(img, Buffer.from("89504e470d0a1a0a", "hex"));
    const mediaSpec = { ...SPEC, pages: [{ path: "index", title: "Home", sections: [{ name: "Pics", html: `<img src="stash:u_1#assets[0]" alt="a"><img src="stash:u_1#assets[0]" alt="b">` }] }] };
    const out = await buildSiteRev(fixtureScope(), makeId, mediaSpec, { deps: { resolveMedia: (r) => (r.itemId === "u_1" ? { file: img, bytes: 8 } : null) } });
    expect(new MakeStore(getStore(fixtureScope("c_site"))).get(makeId)!.madeFrom).toEqual(expect.arrayContaining([{ itemId: "u_1", part: "assets[0]", role: "media" }]));
    const srcs = [...readFileSync(join(makePath(makeId, `site/r${out.version.rev}`).abs, "index.html"), "utf8").matchAll(/src="(media\/m-[0-9a-f]{16}\.png)"/g)].map((m) => m[1]);
    expect(new Set(srcs).size).toBe(1);

    // Restore carries scrub-fallback warning & keeps null spec provenance across repeated restores
    const vid = join(dir, "vid.mp4");
    writeFileSync(vid, "fake-mp4-bytes");
    const sc = fixtureScope("c_site");
    const makes = new MakeStore(getStore(sc));
    const onePage = (html: string, mode: "static" | "scroll" = "static") => ({ title: "Studio", lang: "en", mode, palette: ["#101010", "#fafafa"], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ key: "a", name: "A", html }] }] });
    const failing = { defaultFontFile: null, resolveMedia: (r: { itemId: string }) => (r.itemId === "vid_1" ? { file: vid, bytes: 14 } : null), encodeScrub: async () => { throw new ScrubEncodeError("no ffmpeg"); } } as never;

    const id1 = makes.ensure({ canvasId: "c_site", frameId: "f_res_1", makeType: "site", title: "R1" }).id;
    const film = `<section data-sc-act="scrub" data-sc-span="3"><div data-sc-stage class="sc-stage"><video data-sc-scrub muted playsinline src="stash:vid_1"></video><p data-sc-cue="0.2">Words</p></div></section>`;
    expect((await buildSiteRev(sc, id1, onePage(film, "scroll") as never, { expectRev: 0, deps: failing })).version.warnings).toContain(SCRUB_FALLBACK_WARNING);
    expect((await buildSiteRev(sc, id1, onePage("<p>No film</p>") as never, { expectRev: 1, deps: { defaultFontFile: null } as never })).version.warnings).not.toContain(SCRUB_FALLBACK_WARNING);
    expect((await restoreSiteRev(sc, id1, { rev: 2, restoreRev: 1 }, { defaultFontFile: null } as never)).version.warnings).toContain(SCRUB_FALLBACK_WARNING);

    const id2 = makes.ensure({ canvasId: "c_site", frameId: "f_res_2", makeType: "site", title: "R2" }).id;
    await buildSiteRev(sc, id2, onePage("<p>Version A</p>") as never, { expectRev: 0, deps: { defaultFontFile: null } as never });
    const p1 = join(makePath(id2, "site/r1").abs, "provenance.json");
    writeFileSync(p1, JSON.stringify({ ...JSON.parse(readFileSync(p1, "utf8")), spec: null }));
    await buildSiteRev(sc, id2, onePage("<p>Version B</p>") as never, { expectRev: 1, deps: { defaultFontFile: null } as never });
    const r3 = await restoreSiteRev(sc, id2, { rev: 2, restoreRev: 1 });
    expect(r3.version.warnings).toContain(SITE_SPEC_KEPT_WARNINGS[1]);
    expect(JSON.parse(readFileSync(join(makePath(id2, "site/r3").abs, "provenance.json"), "utf8")).spec).toBeNull();
    await buildSiteRev(sc, id2, onePage("<p>Version C</p>") as never, { expectRev: 3, deps: { defaultFontFile: null } as never });
    expect((await restoreSiteRev(sc, id2, { rev: 4, restoreRev: 3 })).version.warnings).toContain(SITE_SPEC_KEPT_WARNINGS[1]);
  });
});
