// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/** Site maker routes (Maker-D): build, edit, restore, export, state, and the CSP preview route. */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { tempStore } from "../../agent/server/helpers";

const dir = tempStore("site-routes");
const { getStore, MakeStore, makePath } = await import("@stash/data");
const { SITE_PREVIEW_CSP, SELECTION_SCRIPT_HASH } = await import("@stash/maker/site");
const state = await import("@/app/api/makes/[makeId]/site/route");
const build = await import("@/app/api/makes/[makeId]/site/build/route");
const edit = await import("@/app/api/makes/[makeId]/site/edit/route");
const versions = await import("@/app/api/makes/[makeId]/site/versions/route");
const exp = await import("@/app/api/makes/[makeId]/site/export/route");
const preview = await import("@/app/makes/site/[makeId]/[rev]/[[...path]]/route");
const { agentGlobals } = await import("@/agent-server/state");
const { buildSiteRev } = await import("@/maker/site/service");

const BASE = "http://127.0.0.1:5346";
const H = { host: "127.0.0.1:5346" };
const json = (body: unknown, extra: Record<string, string> = {}) => ({ method: "POST", headers: { ...H, "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const ctx = (makeId: string) => ({ params: Promise.resolve({ makeId }) });
const pctx = (makeId: string, rev: string, path?: string[]) => ({ params: Promise.resolve({ makeId, rev, path }) });

const SPEC = {
  title: "Field Notes",
  lang: "en",
  mode: "static" as const,
  palette: ["#151515", "#fdfdfd"],
  fontItemIds: [],
  pages: [
    {
      path: "index",
      title: "Home",
      sections: [
        { name: "Hero", html: `<h1 class="text-5xl font-semibold text-p2 bg-p1 p-[4cqw]">Field Notes</h1><p class="text-lg">A small studio.</p><a href="about">About</a>` },
        { name: "Footer", html: `<footer class="py-8"><p>Made in Stash</p></footer>` },
      ],
    },
    { path: "about", title: "About", sections: [{ name: "About", html: `<p class="max-w-[40ch]">We make things.</p><script>alert(1)</script>` }] },
  ],
};

let makeId = "";
let other = "";
beforeAll(() => {
  const makes = new MakeStore(getStore(fixtureScope("c_site")));
  makeId = makes.ensure({ canvasId: "c_site", frameId: "f_site", makeType: "site", title: "Field Notes" }).id;
  other = makes.ensure({ canvasId: "c_site", frameId: "f_ad", makeType: "ad", title: "Ad" }).id;
});

async function body(res: Response) {
  return (await res.json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

describe("site routes", () => {
  it("starts empty", async () => {
    const res = await state.GET(new Request(`${BASE}/api/makes/${makeId}/site`, { headers: H }), ctx(makeId));
    expect(res.status).toBe(200);
    const s = await body(res);
    expect(s).toMatchObject({ makeId, rev: 0, pages: [], versions: [], spec: null, lastExport: null });
  });

  it("builds a spec into rev 1 with compiled CSS and no scripts", async () => {
    const res = await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: SPEC, expectRev: 0 })), ctx(makeId));
    expect(res.status).toBe(200);
    const out = await body(res);
    expect(out.version).toMatchObject({ rev: 1, kind: "build", note: "Built 2 pages", fromRev: null });
    expect(out.state.pages.map((p: { file: string }) => p.file)).toEqual(["index.html", "about.html"]);
    const rev = makePath(makeId, "site/r1").abs;
    const index = readFileSync(join(rev, "index.html"), "utf8");
    expect(index).toContain('href="about.html"');
    expect(index).toMatch(/<h1 data-stash-id="s0\w+" class="text-5xl/);
    const css = readFileSync(join(rev, "styles.css"), "utf8");
    expect(css).toContain("--color-p1: #151515");
    expect(css).toContain(".bg-p1");
    expect(css).toContain("Inter Variable");
    expect(readFileSync(join(rev, "about.html"), "utf8")).not.toContain("script");
    expect(readdirSync(makePath(makeId, "site/media").abs).some((f) => f.endsWith(".woff2"))).toBe(true);
  });

  it("refuses a stale build with 409 and the current rev", async () => {
    const res = await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: SPEC, expectRev: 0 })), ctx(makeId));
    expect(res.status).toBe(409);
    expect(await body(res)).toMatchObject({ rev: 1 });
  });

  it("edits one text range into a new rev and keeps the old rev", async () => {
    const index = readFileSync(join(makePath(makeId, "site/r1").abs, "index.html"), "utf8");
    const h1 = /<h1 data-stash-id="(s\w+)"/.exec(index)![1]!;
    const res = await edit.POST(new Request(`${BASE}/x`, json({ rev: 1, edits: [{ op: "text", page: "index", stashId: h1, text: "Field <Notes> 2" }] })), ctx(makeId));
    expect(res.status).toBe(200);
    const out = await body(res);
    expect(out.version).toMatchObject({ rev: 2, kind: "edit", note: "Edited 1 text" });
    const next = readFileSync(join(makePath(makeId, "site/r2").abs, "index.html"), "utf8");
    expect(next).toBe(index.replace(">Field Notes</h1>", ">Field &lt;Notes&gt; 2</h1>"));
    expect(readFileSync(join(makePath(makeId, "site/r1").abs, "index.html"), "utf8")).toBe(index);
    const stale = await edit.POST(new Request(`${BASE}/x`, json({ rev: 1, edits: [{ op: "text", page: "index", stashId: h1, text: "x" }] })), ctx(makeId));
    expect(stale.status).toBe(409);
    const missing = await edit.POST(new Request(`${BASE}/x`, json({ rev: 2, edits: [{ op: "text", page: "index", stashId: "s0zzz", text: "x" }] })), ctx(makeId));
    expect(missing.status).toBe(404);
    expect(existsSync(makePath(makeId, "site/r3").abs)).toBe(false);
  });

  it("steps back by restoring an older rev into a new rev", async () => {
    const res = await versions.POST(new Request(`${BASE}/x`, json({ rev: 2, restoreRev: 1 })), ctx(makeId));
    expect(res.status).toBe(200);
    const out = await body(res);
    expect(out.version).toMatchObject({ rev: 3, kind: "restore", fromRev: 1 });
    expect(readFileSync(join(makePath(makeId, "site/r3").abs, "index.html"), "utf8")).toBe(readFileSync(join(makePath(makeId, "site/r1").abs, "index.html"), "utf8"));
    const list = await body(await versions.GET(new Request(`${BASE}/x`, { headers: H }), ctx(makeId)));
    expect(list.versions.map((v: { rev: number }) => v.rev)).toEqual([3, 2, 1]);
    // audit 2026-12-09: the restored rev brings back the spec and sources it was built from.
    const r1 = JSON.parse(readFileSync(join(makePath(makeId, "site/r1").abs, "provenance.json"), "utf8"));
    expect(r1.spec).toMatchObject({ title: SPEC.title });
    expect(JSON.parse(readFileSync(join(makePath(makeId, "site/r3").abs, "provenance.json"), "utf8"))).toEqual(r1);
    expect(out.state.spec).toMatchObject({ title: SPEC.title });
  });

  it("exports a self-contained folder without the preview script", async () => {
    const res = await exp.POST(new Request(`${BASE}/x`, json({})), ctx(makeId));
    expect(res.status).toBe(200);
    const out = await body(res);
    expect(out.rev).toBe(3);
    expect(out.folder).toBe(makePath(makeId, "export/site-r3").abs);
    expect(out.files).toEqual(expect.arrayContaining(["index.html", "about.html", "styles.css"]));
    expect(out.files.some((f: string) => f.startsWith("media/f-"))).toBe(true);
    expect(readFileSync(join(out.folder, "index.html"), "utf8")).not.toContain("<script");
    const s = await body(await state.GET(new Request(`${BASE}/x`, { headers: H }), ctx(makeId)));
    expect(s.lastExport).toMatchObject({ rev: 3, folder: out.folder });
  });

  it("refuses foreign callers, bad input, unknown and non-site makes", async () => {
    const foreign = await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: SPEC }, { origin: "http://evil.example" })), ctx(makeId));
    expect(foreign.status).toBe(403);
    expect((await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: { ...SPEC, pages: [] } })), ctx(makeId))).status).toBe(400);
    // audit 2026-12-09 #137: a text/plain body is refused, not read as {}.
    const plain = await exp.POST(new Request(`${BASE}/x`, { method: "POST", headers: { ...H, "content-type": "text/plain" }, body: "hello" }), ctx(makeId));
    expect(plain.status).toBe(415);
    expect((await state.GET(new Request(`${BASE}/x`, { headers: H }), ctx("m_" + "0".repeat(32)))).status).toBe(404);
    expect((await state.GET(new Request(`${BASE}/x`, { headers: H }), ctx("../etc"))).status).toBe(404);
    expect((await state.GET(new Request(`${BASE}/x`, { headers: H }), ctx(other))).status).toBe(400);
  });

  it("refuses an agent run that is not live, and items outside a live run's allowed set", async () => {
    const run = "r_" + "a".repeat(32);
    const withImg = { ...SPEC, pages: [{ ...SPEC.pages[0]!, sections: [{ name: "Pic", html: `<img src="stash:lib-item-1" alt="x">` }] }] };
    const dead = await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: withImg }, { "x-stash-agent-run": run })), ctx(makeId));
    expect(dead.status).toBe(403);
    agentGlobals().runs.set(run, { runId: run, scope: "canvas:c_site", agentName: "a", conversationId: "c", storeScope: fixtureScope(), allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(["other"]), push: () => undefined });
    try {
      const outside = await build.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: withImg }, { "x-stash-agent-run": run })), ctx(makeId));
      expect(outside.status).toBe(403);
      expect((await body(outside)).error).toMatch(/lib-item-1/);
    } finally {
      agentGlobals().runs.delete(run);
    }
  });
});

describe("site preview route", () => {
  const get = (rev: string, path?: string[], headers: Record<string, string> = H) => preview.GET(new Request(`${BASE}/makes/site/${makeId}/${rev}/${(path ?? []).join("/")}`, { headers }), pctx(makeId, rev, path));

  it("serves pages with the strict CSP, nosniff and the selection script", async () => {
    const res = await get("1", ["index.html"], { ...H, "sec-fetch-site": "cross-site", origin: "null" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(SITE_PREVIEW_CSP);
    expect(SITE_PREVIEW_CSP).toContain(`script-src '${SELECTION_SCRIPT_HASH}'`);
    expect(SITE_PREVIEW_CSP).toContain("default-src 'none'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await res.text();
    expect(html).toContain("<script>");
    expect(html).toContain("stash-site-select");
    // A bare rev URL redirects to index.html so relative styles.css and media resolve (audit 2026-12-09 #29).
    const bare = await get("1");
    expect(bare.status).toBe(308);
    expect(bare.headers.get("location")).toBe(`/makes/site/${makeId}/1/index.html`);
  });

  it("serves an opaque remote iframe and its styles with the existing CSP and containment", async () => {
    const host = "team-host.example:5692";
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN","https://" + host);
    vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST","team-host.example:5693");
    try {
      const opaque = {host,origin:"null","sec-fetch-site":"cross-site"};
      const r = await get("1",["index.html"],opaque);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-security-policy")).toBe(SITE_PREVIEW_CSP);
      expect(await r.text()).toContain("Field Notes");
      expect((await get("1",["styles.css"],opaque)).status).toBe(200);
      expect((await get("1",["nope.html"],opaque)).status).toBe(404);
      expect((await get("1",["index.html"],{...opaque,host:"foreign.example"})).status).toBe(403);
    } finally { vi.unstubAllEnvs(); }
  });

  it("answers HEAD with the same headers and no body", async () => {
    const res = await preview.HEAD(new Request(`${BASE}/makes/site/${makeId}/1/index.html`, { method: "HEAD", headers: H }), pctx(makeId, "1", ["index.html"]));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(SITE_PREVIEW_CSP);
    expect(await res.text()).toBe("");
  });

  it("serves CSS and fonts (fonts with ACAO *)", async () => {
    const css = await get("1", ["styles.css"]);
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(css.headers.get("access-control-allow-origin")).toBeNull();
    const font = readdirSync(makePath(makeId, "site/media").abs).find((f) => f.endsWith(".woff2"))!;
    const res = await get("1", ["media", font]);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe(SITE_PREVIEW_CSP);
  });

  it("404s on bad revs, traversal, unknown files and makes", async () => {
    writeFileSync(join(dir, "secret.html"), "secret");
    for (const [rev, path] of [
      ["9", ["index.html"]],
      ["0", ["index.html"]],
      ["1x", ["index.html"]],
      ["1", ["..", "secret.html"]],
      ["1", ["media", ".."]],
      ["1", ["media", "x", "y"]],
      ["1", ["nope.html"]],
      ["1", ["index.js"]],
    ] as [string, string[]][]) {
      const res = await get(rev, path);
      expect(res.status, `${rev}/${path.join("/")}`).toBe(404);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
    const unknown = await preview.GET(new Request(`${BASE}/x`, { headers: H }), pctx("m_" + "1".repeat(32), "1", ["index.html"]));
    expect(unknown.status).toBe(404);
  });

  it("refuses a non-loopback host", async () => {
    expect((await get("1", ["index.html"], { host: "evil.example" })).status).toBe(403);
  });
});

describe("site service media", () => {
  it("copies resolved media once into the shared media folder and records madeFrom", async () => {
    const img = join(dir, "pic.png");
    writeFileSync(img, Buffer.from("89504e470d0a1a0a", "hex"));
    const spec = { ...SPEC, pages: [{ path: "index", title: "Home", sections: [{ name: "Pics", html: `<img src="stash:u_1#assets[0]" alt="a"><img src="stash:u_1#assets[0]" alt="b">` }] }] };
    const out = await buildSiteRev(fixtureScope(), makeId, spec, { deps: { resolveMedia: (r) => (r.itemId === "u_1" ? { file: img, bytes: 8 } : null) } });
    const make = new MakeStore(getStore(fixtureScope("c_site"))).get(makeId)!;
    expect(make.madeFrom).toEqual(expect.arrayContaining([{ itemId: "u_1", part: "assets[0]", role: "media" }]));
    const html = readFileSync(join(makePath(makeId, `site/r${out.version.rev}`).abs, "index.html"), "utf8");
    const srcs = [...html.matchAll(/src="(media\/m-[0-9a-f]{16}\.png)"/g)].map((m) => m[1]);
    expect(srcs).toHaveLength(2);
    expect(new Set(srcs).size).toBe(1);
  });
});
