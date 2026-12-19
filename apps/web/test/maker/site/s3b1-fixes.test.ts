// @vitest-environment node
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tempStore } from "../../agent/server/helpers";
import { fixtureScope } from "../../fixture-store";
import { SiteStateSchema as OldStateSchema, SiteWriteResponseSchema as OldWriteSchema } from "./fixtures/a12716a-site-schema";
import { loadLegacyFixture, type LegacyFixtureName } from "./legacy-fixtures";
import { BASE, H, idOf, initLibrary, jsonBody, jsonInit, liveRun, routeCtx } from "./server-helpers";

const lib = vi.hoisted(() => ({ files: {} as Record<string, string>, reads: [] as { itemId: string; slot: string }[], fontReads: 0, during: null as null | ((itemId: string) => void) }));
vi.mock("@/maker/site/resolve", async (orig) => {
  const { readFileSync: read } = await import("node:fs");
  return {
    ...(await orig<object>()),
    resolveSiteMedia: (ref: { itemId: string }, _f: unknown, _s: unknown, slot = "any") => {
      lib.reads.push({ itemId: ref.itemId, slot });
      lib.during?.(ref.itemId);
      const f = lib.files[ref.itemId];
      if (!f) return null;
      return slot === "image" && f.endsWith(".mp4") ? { file: lib.files.img_1!, bytes: read(lib.files.img_1!).length } : { file: f, bytes: read(f).length };
    },
    resolveSiteFonts: (ids: readonly string[]) => (lib.fontReads++, { fonts: ids.map((itemId) => ({ itemId, family: "Testa", files: [] })), warnings: [] }),
  };
});

const dir = tempStore("site-s3b1-fixes");
initLibrary(dir);
const { commitMakeVersion, getStore, MakeStore, makePath } = await import("@stash/data");
const { buildSite, mediaFileName, ScrubEncodeError, sectionRange, writeSiteChange } = await import("@stash/maker/site");
const { targetedChangesSinceBuild } = await import("@stash/schema");
const { buildSiteRev, changeSiteRev, editSiteRev, rebuildSectionRev, restoreSiteRev, siteState, SCRUB_FALLBACK_WARNING } = await import("@/maker/site/service");
const { writeSitePlan, EMPTY_PLAN } = await import("@/maker/site/plan-store");
const { siteScrubCacheDir } = await import("@/maker/site/paths");
const { editsSinceBuild } = await import("@/maker/site/versions");
const { agentGlobals } = await import("@/agent-server/state");
const buildRoute = await import("@/app/api/makes/[makeId]/site/build/route");
const editRoute = await import("@/app/api/makes/[makeId]/site/edit/route");
const sectionRoute = await import("@/app/api/makes/[makeId]/site/section/route");
const stateRoute = await import("@/app/api/makes/[makeId]/site/route");
const changeRoute = await import("@/app/api/makes/[makeId]/site/change/route");

const src = join(dir, "src");
mkdirSync(src, { recursive: true });
for (let k = 1; k <= 70; k++) { lib.files[`img_${k}`] = join(src, `img${k}.jpg`); writeFileSync(lib.files[`img_${k}`]!, `image-bytes-${k}`); }
lib.files.vid_1 = join(src, "vid.mp4");
writeFileSync(lib.files.vid_1, "fake-mp4-bytes-v1");
writeFileSync(join(src, "scrub.mp4"), "fake-scrub-video");
writeFileSync(join(src, "scrub-poster.jpg"), "fake-scrub-poster");

let encodes = 0, n = 0;
const deps = (extra: Record<string, unknown> = {}) => ({
  defaultFontFile: null,
  encodeScrub: async () => (encodes++, { video: join(src, "scrub.mp4"), poster: join(src, "scrub-poster.jpg") }),
  ...extra,
}) as never;

const sc = fixtureScope("c_s3b1f");
const store = () => getStore(sc);
const newMake = () => new MakeStore(store()).ensure({ canvasId: "c_s3b1f", frameId: `f_s3b1f_${++n}`, makeType: "site", title: "Studio" }).id;
const page = (id: string, rev: number, file = "index.html") => readFileSync(join(makePath(id, `site/r${rev}`).abs, file), "utf8");
const mediaDir = (id: string) => makePath(id, "site/media").abs;
const state = (id: string) => siteState(id, store());
const reads = () => lib.reads.length;
const norm = (s: string) => s.replace(/data-stash-id="[^"]+"/g, 'data-stash-id="normalized"');
const sharedFragments = (html: string) => [/<header\b[\s\S]*?<\/header>/.exec(html)?.[0], /<footer\b[\s\S]*?<\/footer>/.exec(html)?.[0]];

const SPEC = {
  title: "Studio", lang: "en", mode: "static" as const, palette: ["#101010", "#fafafa"], fontItemIds: [] as string[],
  header: { html: `<nav class="flex gap-4"><a href="index">Home</a><a href="about">About</a></nav>` },
  footer: { html: `<p class="text-sm">Made by Studio</p>` },
  pages: [
    {
      path: "index", title: "Home", sections: [
        { key: "hero", name: "Hero", html: `<section class="p-8"><h1 class="text-5xl">Hello there</h1><p>Intro text</p><img src="stash:img_1" class="w-full" alt="Hero image"></section>` },
        { key: "work", name: "Work", html: `<h2 id="anchor-work" class="text-3xl">Work</h2><p>Work text</p><a href="https://example.com/">Elsewhere</a>` },
      ],
    },
    { path: "about", title: "About", sections: [{ key: "team", name: "Team", html: `<h2>Team</h2><p>We are a team.</p>` }] },
  ],
};
type Spec = typeof SPEC;
const onePage = (sections: { key: string; name: string; html: string }[], extra: Partial<Spec> = {}) =>
  ({ ...SPEC, header: undefined, footer: undefined, pages: [{ path: "index", title: "Home", sections }], ...extra }) as unknown as Spec;
const two = { ...SPEC, pages: [{ ...SPEC.pages[0]!, sections: [...SPEC.pages[0]!.sections, { key: "quote", name: "Quote", html: "<p>Quote</p>" }] }, SPEC.pages[1]!] };

async function built(spec: unknown = SPEC, d = deps()): Promise<string> {
  const id = newMake();
  await buildSiteRev(sc, id, spec as never, { expectRev: 0, deps: d });
  return id;
}
const snapshot = (id: string) => ({
  rev: state(id).rev, versions: state(id).versions.length, spec: JSON.stringify(new MakeStore(store()).get(id)!.spec),
  provenance: readdirSync(makePath(id, "site").abs).filter((f) => /^r\d+$/.test(f)).sort().map((f) => readFileSync(join(makePath(id, `site/${f}`).abs, "provenance.json"), "utf8")),
  site: readdirSync(makePath(id, "site").abs).sort(),
  media: existsSync(mediaDir(id)) ? readdirSync(mediaDir(id)).sort() : null,
  scrubCache: existsSync(siteScrubCacheDir(id)) ? readdirSync(siteScrubCacheDir(id)).sort() : null,
});
const complete = (id: string) => ({
  ...snapshot(id),
  files: state(id).versions.flatMap((v) => [...v.pages.map((p) => p.file), "styles.css"].map((f) => page(id, v.rev, f))),
  mediaBytes: existsSync(mediaDir(id)) ? readdirSync(mediaDir(id)).sort().map((f) => readFileSync(join(mediaDir(id), f)).toString("base64")) : null,
});
const live = (run: string, sources: string[] = []) => agentGlobals().runs.set(run, liveRun(run, "canvas:c_s3b1f", sources) as never);
const loadLegacy = (name: LegacyFixtureName) => { const id = newMake(); loadLegacyFixture(store(), id, makePath(id, "site").abs, name); return id; };

type Op = import("@stash/schema").SiteWriteOp;
const change = (id: string, ops: Op[], d = deps(), rev = state(id).rev) => changeSiteRev(sc, id, { expectRev: rev, ops }, d);
const route = (id: string, input: unknown, headers = {}) => changeRoute.POST(new Request(`${BASE}/x`, jsonInit(input, headers)), routeCtx(id));
const insert = (html = "<p>New</p>", position: import("@stash/schema").SitePosition = { at: "end" }): Op => ({ op: "insert", page: "index", html, position });
const move = (key: string, position: import("@stash/schema").SitePosition): Op => ({ op: "move", key, position });
const remove = (key: string): Op => ({ op: "remove_section", key });
const text = (stashId: string, value: string, p = "index"): Op => ({ op: "text", page: p, stashId, text: value });
const del = (stashId: string, p = "index"): Op => ({ op: "remove_element", page: p, stashId });
async function refuse(id: string, ops: Op[], expected: object, d = deps()) {
  const before = complete(id);
  await expect(change(id, ops, d)).rejects.toMatchObject(expected);
  expect(complete(id)).toEqual(before);
}
async function clean(id: string, rev = state(id).rev) {
  const prov = JSON.parse(page(id, rev, "provenance.json"));
  const out = join(dir, `${id}-proof-${rev}`);
  const draw = await buildSite({ spec: prov.spec, bindings: prov.bindings, outDir: out, mediaDir: mediaDir(id), resolveMedia: () => { throw Error("unexpected unbound media"); }, fonts: [], defaultFont: null });
  for (const p of draw.pages) expect(norm(readFileSync(join(out, p.file), "utf8")), p.file).toBe(norm(page(id, rev, p.file)));
  expect(readFileSync(join(out, "styles.css"), "utf8")).toBe(page(id, rev, "styles.css"));
}
const part = (id: string, rev: number, key: string, file = "index.html") => {
  const html = page(id, rev, file), r = sectionRange(html, key)!;
  return html.slice(r.start, r.end);
};

describe("S3b-1 regression fixes (B1-B5, W1-W8, N1-N4, D4, D12)", () => {
  it("B1/N4/B2/N1: validates spec before scrub encode, catches collisions past warning cap, and compares final deduped bytes", async () => {
    const big = `<h1>Title</h1><p>${"lorem ".repeat(6500)}</p>`;
    const id1 = await built(onePage([{ key: "big", name: "Big", html: big }]));
    const b1 = snapshot(id1);
    await expect(editSiteRev(sc, id1, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(page(id1, 1), "h1", "Title"), text: "y".repeat(2000) }] }, deps())).rejects.toMatchObject({ status: 422 });
    expect(snapshot(id1)).toEqual(b1);

    // N4: invalid_spec runs no scrub encode
    const film = `<section data-sc-act="scrub" data-sc-span="3"><div data-sc-stage class="sc-stage"><video data-sc-scrub muted playsinline src="stash:vid_1"></video></div></section>`;
    const id2 = await built(onePage([{ key: "film", name: "Film", html: film }, { key: "short", name: "Short", html: big }], { mode: "scroll" } as never));
    rmSync(siteScrubCacheDir(id2), { recursive: true, force: true });
    rmSync(join(mediaDir(id2), page(id2, 1).match(/src="media\/([^"]+\.mp4)"/)![1]!));
    let cacheWrites = 0;
    const caching = deps({ authorized: ["vid_1"], encodeScrub: async () => (cacheWrites++, { video: join(src, "scrub.mp4"), poster: join(src, "scrub-poster.jpg") }) });
    const b2 = snapshot(id2);
    await expect(editSiteRev(sc, id2, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(page(id2, 1), "h1", "Title"), text: "y".repeat(2000) }] }, caching)).rejects.toMatchObject({ status: 422, extra: { code: "invalid_spec" } });
    expect([cacheWrites, snapshot(id2)]).toEqual([0, b2]);

    // B2: collision past 50-warning cap + third duplicate use
    const fill = (name: string) => ({ key: name.toLowerCase(), name, html: Array.from({ length: 30 }, (_, k) => `<x-t${k}>t${k}</x-t${k}>`).join("") });
    const id3 = await built(onePage([{ key: "hero", name: "Hero", html: "<p>Hero</p>" }, fill("FillA"), fill("FillB"), { key: "work", name: "Work", html: `<h2 id="anchor-work">Work</h2>` }]));
    expect(state(id3).versions.at(-1)!.warnings.length).toBeGreaterThanOrEqual(50);
    await expect(rebuildSectionRev(sc, id3, { rev: 1, key: "hero", html: `<p id="anchor-work">Clash</p>` }, deps())).rejects.toMatchObject({ status: 422, extra: { code: "collision" } });

    // N1: deduped duplicate stays intact on unrelated edit, refuses if removing first alters second's bytes
    const id4 = await built(onePage([{ key: "one", name: "One", html: `<p id="anchor-dup">First</p>` }, { key: "two", name: "Two", html: `<p id="anchor-dup">Second</p>` }, { key: "three", name: "Three", html: "<p>Third</p>" }]));
    await expect(rebuildSectionRev(sc, id4, { rev: 1, key: "three", html: `<p id="anchor-dup">Third</p>` }, deps())).rejects.toMatchObject({ status: 422 });
    const out4 = await editSiteRev(sc, id4, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(page(id4, 1), "p", "Third"), text: "Third 2" }] }, deps());
    expect(out4.version.rev).toBe(2);
    await expect(rebuildSectionRev(sc, id4, { rev: 2, key: "one", html: "<p>First, no id</p>" }, deps())).rejects.toMatchObject({ status: 422, extra: { code: "structure" } });
  });

  it("B3/B4/B5/R1/EDIT: exact slot auth, scroll plan mode auth, concurrent shared media safety, deep history & rev-0 race", async () => {
    const run = "r_" + "b3".repeat(16);
    const agent = { "x-stash-agent-run": run };
    const id = await built(onePage([{ key: "hero", name: "Hero", html: `<section><h1>Hi</h1><img src="stash:vid_1" alt="poster"></section>` }]));
    live(run);
    try {
      lib.reads.length = 0;
      expect((await sectionRoute.POST(new Request(`${BASE}/x`, jsonInit({ rev: 1, key: "hero", html: `<section><h1>Hi</h1><video src="stash:vid_1"></video></section>` }, agent)), routeCtx(id))).status).toBe(403);
      expect(reads()).toBe(0);
      const idS = await built();
      writeSitePlan(idS, { ...EMPTY_PLAN, mode: "scroll" });
      lib.reads.length = 0;
      expect((await buildRoute.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: state(idS).spec, expectRev: 1 }, agent)), routeCtx(idS))).status).toBe(403);
      expect(reads()).toBe(0);
      expect((await buildRoute.POST(new Request(`${BASE}/x`, jsonInit({ source: "canvas", expectRev: 1 }, agent)), routeCtx(idS))).status).toBe(403);
      // Rev 0 requires expectRev; concurrent rev-0 builds land one
      const plain = onePage([{ key: "a", name: "A", html: "<p>One</p>" }]);
      const other = onePage([{ key: "a", name: "A", html: "<p>Other</p>" }]);
      const m0 = newMake();
      expect((await buildRoute.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: plain }, agent)), routeCtx(m0))).status).toBe(409);
      const both = await Promise.all([plain, other].map((s) => buildRoute.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: s, expectRev: 0 }, agent)), routeCtx(m0))));
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);

      // Deep restore chain (>200 rows) + missing predecessor row + client editsSinceBuild null
      const cid = newMake();
      for (let rev = 1; rev <= 202; rev++) {
        const kind = rev === 2 ? "edit" : rev > 200 ? "restore" : "build";
        commitMakeVersion(store(), { makeId: cid, expectRev: rev - 1, kind, json: (r) => ({ rev: r, kind, createdAt: "2026-12-09T00:00:00.000Z", note: kind, pages: [{ path: "index", title: "Home", file: "index.html" }], bytes: 1, fromRev: kind === "restore" ? 2 : null, source: null, warnings: [] }), patch: { spec: plain as never } });
      }
      expect(editsSinceBuild(state(cid))).toBeNull();
      const deep = await buildRoute.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: other, expectRev: 202 }, agent)), routeCtx(cid));
      expect([deep.status, (await jsonBody(deep)).code]).toEqual([409, "has_targeted_changes"]);
      store().prepare("DELETE FROM make_versions WHERE workspace_id = :workspace AND make_id = ? AND rev = ?").run(cid, 2);
      expect((await buildRoute.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: other, expectRev: 202 }, agent)), routeCtx(cid))).status).toBe(409);
    } finally { agentGlobals().runs.delete(run); }

    // Unchanged bound redraw never consults library; dead run on edit is 403; service authorized=[] is 403
    const idR = await built();
    lib.reads.length = 0;
    expect((await buildRoute.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: state(idR).spec, expectRev: 1 })), routeCtx(idR))).status).toBe(200);
    expect(reads()).toBe(0);
    await expect(rebuildSectionRev(sc, idR, { rev: 2, key: "hero", html: `<section><img src="stash:img_2" alt="x"></section>` }, deps({ authorized: [] }))).rejects.toMatchObject({ status: 403 });
    expect((await editRoute.POST(new Request(`${BASE}/x`, jsonInit({ rev: 2, edits: [{ op: "text", page: "index", stashId: idOf(page(idR, 2), "h1", "Hello there"), text: "x" }] }, { "x-stash-agent-run": "r_" + "d".repeat(32) })), routeCtx(idR))).status).toBe(403);

    // B4: losing concurrent writer never deletes winner's shared media file
    const idB4 = await built();
    const shared = mediaFileName({ itemId: "img_2", part: null }, lib.files.img_2!);
    lib.during = (itemId) => {
      if (itemId !== "img_3") return;
      lib.during = null;
      const target = join(mediaDir(idB4), shared);
      if (!existsSync(target)) cpSync(lib.files.img_2!, target);
      const r2 = makePath(idB4, "site/r2").abs;
      mkdirSync(r2, { recursive: true });
      writeFileSync(join(r2, "index.html"), page(idB4, 1).replace("</main>", `<img src="media/${shared}" alt="w"></main>`));
      commitMakeVersion(store(), { makeId: idB4, expectRev: 1, kind: "section", json: (rev) => ({ ...state(idB4).versions[0], rev, kind: "section" }) });
    };
    try { await expect(rebuildSectionRev(sc, idB4, { rev: 1, key: "hero", html: `<section><img src="stash:img_2"><img src="stash:img_3"></section>` }, deps())).rejects.toMatchObject({ status: 409 }); }
    finally { lib.during = null; }
    expect(existsSync(join(mediaDir(idB4), shared))).toBe(true);
  });

  it("W1-W8/N2/D4/D12: anchor wrapper, media cap, parse5 repair, legacy lift 409, scrub warnings/re-encode, schema compat, wrappers, restore", async () => {
    // W1: wrapper anchor kept
    const idW1 = await built(onePage([{ key: "hero", name: "Hero", html: `<p>Hero</p><a href="#work">See</a>` }, { key: "work", name: "Work", html: `<h2>Work</h2><p>Body</p>` }]));
    const outW1 = await rebuildSectionRev(sc, idW1, { rev: 1, key: "work", html: `<section class="p-4"><h2>New</h2></section>` }, deps());
    expect(page(idW1, 2)).toMatch(/<section data-stash-id="[^"]+" data-stash-section="work" id="work"/);
    expect(outW1.version.warnings.join("\n")).not.toContain("has no target");

    // W2: 60-image cap
    const imgs = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, k) => `<img src="stash:img_${a + k}" alt="i">`).join("");
    const idW2 = await built(onePage([{ key: "early", name: "Early", html: "<p>E</p>" }, { key: "one", name: "One", html: `<div>${imgs(1, 30)}</div>` }, { key: "two", name: "Two", html: `<div>${imgs(31, 60)}</div>` }, { key: "late", name: "Late", html: "<p>L</p>" }]));
    for (const k of ["early", "late"]) await expect(rebuildSectionRev(sc, idW2, { rev: 1, key: k, html: `<p>New</p><img src="stash:img_61">` }, deps())).rejects.toMatchObject({ status: 422 });

    // W3: foster parenting & adoption agency refuse; neighbours succeed
    const idW3 = await built(onePage([{ key: "a", name: "A", html: `<p>Before</p><table><p>Moved</p></table><b>1<p>2</b>3</p><p>After</p>` }]));
    const vW3 = page(idW3, 1);
    await expect(editSiteRev(sc, idW3, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(vW3, "p", "Moved"), text: "M2" }] }, deps())).rejects.toMatchObject({ status: 400, extra: { code: "ambiguous" } });
    for (const [, bid] of vW3.matchAll(/<b data-stash-id="(s[0-9a-z]+)">[^<]*<\/b>/g))
      await expect(editSiteRev(sc, idW3, { rev: 1, edits: [{ op: "text", page: "index", stashId: bid!, text: "X" }] }, deps())).rejects.toMatchObject({ status: 400, extra: { code: "ambiguous" } });
    expect((await editSiteRev(sc, idW3, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(vW3, "p", "Before"), text: "B2" }, { op: "text", page: "index", stashId: idOf(vW3, "p", "After"), text: "A2" }] }, deps())).version.rev).toBe(2);

    // W4: unmapped legacy href is 409 needs_rebuild
    const idW4 = await built(onePage([{ key: "a", name: "A", html: `<p>Text</p><a href="#one">Link` }]));
    cpSync(makePath(idW4, "site/r1").abs, makePath(idW4, "site/r2").abs, { recursive: true });
    writeFileSync(join(makePath(idW4, "site/r2").abs, "index.html"), page(idW4, 1).replace(`href="#one"`, `href="#two"`));
    const prov4 = JSON.parse(readFileSync(join(makePath(idW4, "site/r2").abs, "provenance.json"), "utf8"));
    delete prov4.bindings;
    writeFileSync(join(makePath(idW4, "site/r2").abs, "provenance.json"), JSON.stringify(prov4));
    commitMakeVersion(store(), { makeId: idW4, expectRev: 1, kind: "edit", json: (rev) => ({ ...state(idW4).versions[0], rev, kind: "edit", specSync: undefined }) });
    await expect(editSiteRev(sc, idW4, { rev: 2, edits: [{ op: "text", page: "index", stashId: idOf(page(idW4, 2), "p", "Text"), text: "T2" }] }, deps())).rejects.toMatchObject({ status: 409, extra: { code: "needs_rebuild" } });

    // W5/N2/W6: scrub fallback warnings & re-encode on missing scrub file; repaired link warning
    const film = (item: string) => `<section data-sc-act="scrub" data-sc-span="3"><div data-sc-stage class="sc-stage"><img class="sc-stage__poster" src="stash:${item}" alt=""><video data-sc-scrub muted playsinline src="stash:${item}"></video></div></section>`;
    const failing = deps({ encodeScrub: async () => { throw new ScrubEncodeError("no ffmpeg"); } });
    lib.files.vid_2 = lib.files.vid_1!;
    try {
      const idN2 = await built(onePage([{ key: "one", name: "One", html: film("vid_1") }, { key: "two", name: "Two", html: film("vid_2") }], { mode: "scroll" } as never), failing);
      expect((await rebuildSectionRev(sc, idN2, { rev: 1, key: "two", html: "<p>No film</p>" }, failing)).version.warnings).toContain(SCRUB_FALLBACK_WARNING);
      expect((await rebuildSectionRev(sc, idN2, { rev: 2, key: "one", html: "<p>No film</p>" }, failing)).version.warnings).not.toContain(SCRUB_FALLBACK_WARNING);
    } finally { delete lib.files.vid_2; }

    const idW6 = await built(onePage([{ key: "film", name: "Film", html: film("vid_1") }], { mode: "scroll" } as never));
    const encName = mediaFileName({ itemId: "vid_1", part: null }, join(src, "scrub.mp4"));
    rmSync(join(mediaDir(idW6), encName));
    encodes = 0;
    await buildSiteRev(sc, idW6, state(idW6).spec!, { expectRev: 1, deps: deps({ authorized: ["vid_1"] }) });
    expect([encodes, page(idW6, 2).includes(`src="media/${encName}"`)]).toEqual([1, true]);

    const idL = await built(onePage([{ key: "a", name: "A", html: `<h2 id="anchor-x">X</h2><a href="#anchor-nowhere">Go</a>` }], { fontItemIds: ["font_1"] }));
    const aId = /<a data-stash-id="(s[0-9a-z]+)"/.exec(page(idL, 1))![1]!;
    const outL = await editSiteRev(sc, idL, { rev: 1, edits: [{ op: "attr", page: "index", stashId: aId, name: "href", value: "#anchor-x" }] }, deps());
    expect(outL.version.warnings.join("\n")).not.toContain("has no target");
    expect(outL.version.warnings.join("\n")).toContain("font Testa has no font files");

    // W8 + D4 + D12: old schema compat, anchor rejected on public POST, wrappers refused, restore matches r1
    const idW8 = newMake();
    const resW8 = await buildRoute.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: SPEC, expectRev: 0 })), routeCtx(idW8));
    expect(OldWriteSchema.safeParse(await resW8.json()).error).toBeUndefined();
    expect(OldStateSchema.safeParse(await (await stateRoute.GET(new Request(`${BASE}/x`, { headers: H }), routeCtx(idW8))).json()).error).toBeUndefined();
    expect(JSON.stringify(new MakeStore(store()).get(idW8)!.spec)).toContain('"anchor":"work"');
    expect((await buildRoute.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: { ...SPEC, pages: [{ ...SPEC.pages[0]!, sections: [{ ...SPEC.pages[0]!.sections[1]!, anchor: "work" }] }, SPEC.pages[1]] }, expectRev: 1 })), routeCtx(idW8))).status).toBe(400);

    const v8 = page(idW8, 1);
    for (const re of [/<header data-stash-id="(s[0-9a-z]+)">/, /<footer data-stash-id="(s[0-9a-z]+)">/, /<section data-stash-id="(s[0-9a-z]+)" data-stash-section="work"/])
      await expect(editSiteRev(sc, idW8, { rev: 1, edits: [{ op: "text", page: "index", stashId: re.exec(v8)![1]!, text: "x" }] }, deps())).rejects.toMatchObject({ status: 400, extra: { code: "wrapper" } });
    await editSiteRev(sc, idW8, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(v8, "h1", "Hello there"), text: "Edited" }] }, deps());
    await restoreSiteRev(sc, idW8, { rev: 2, restoreRev: 1 }, deps());
    for (const f of ["index.html", "about.html", "styles.css"]) expect(page(idW8, 3, f)).toBe(page(idW8, 1, f));
    expect(JSON.parse(page(idW8, 3, "provenance.json")).bindings).toEqual(JSON.parse(page(idW8, 1, "provenance.json")).bindings);
  });
});

describe("S3b-2a structural transactions & invariants", () => {
  it("2a-1/2/3: insert, move, remove preserve survivor bytes and derive dead-link warnings at cap", async () => {
    const id = await built();
    const ins = await change(id, [
      { op: "insert", page: "index", name: "Work", html: "<section><h2>New work</h2></section>", position: { before: "work" } },
      { op: "insert", page: "index", html: "<p>Pricing</p>", position: { after: "hero" } },
    ]);
    expect(ins.state.spec!.pages[0]!.sections.map((s) => s.key)).toEqual(["hero", "section", "work-2", "work"]);
    for (const k of ["hero", "work"]) expect(part(id, 2, k)).toBe(part(id, 1, k));
    expect([page(id, 2, "about.html"), sharedFragments(page(id, 2))]).toEqual([page(id, 1, "about.html"), sharedFragments(page(id, 1))]);
    await clean(id);

    const fill = (name: string) => ({ key: name, name, html: Array.from({ length: 30 }, (_, k) => `<x-t${k}>x</x-t${k}>`).join("") });
    const id2 = await built({
      ...two, header: { html: '<nav><a href="index">Home</a><a href="about">About</a><a href="index#work">Work nav</a></nav>' },
      pages: [
        { ...two.pages[0]!, sections: [...two.pages[0]!.sections, fill("fill-a"), fill("fill-b"), { key: "link", name: "Link", html: '<a href="#work">Local</a>' }] },
        { ...two.pages[1]!, sections: [...two.pages[1]!.sections, { key: "remote", name: "Remote", html: '<a href="index#work">Cross</a>' }] },
      ],
    });
    await change(id2, [move("work", { after: "quote" })]);
    expect(state(id2).spec!.pages[0]!.sections.map((s) => s.key).slice(0, 3)).toEqual(["hero", "quote", "work"]);
    expect((await change(id2, [move("work", { after: "quote" }), move("work", { before: "work" })])).unchanged).toBe(true);
    const rem = await change(id2, [remove("work")]);
    expect(rem.version.warnings).toHaveLength(50);
    expect(rem.version.warnings).toEqual(expect.arrayContaining(['page "index": link #work has no target', 'page "about": link index.html#work has no target']));
    await clean(id2);
    expect((await change(id2, [{ op: "insert", page: "index", name: "Work", html: "<p>Restored</p>", position: { after: "hero" } }])).version.warnings.some((w) => w.includes("has no target"))).toBe(false);
  });

  it("2a-4/5/6/11/14: remove_element, mixed ordered ops, labels, dedupe transfer, and bounds", async () => {
    const id = await built({
      ...two,
      header: { html: '<nav><a href="index">Home</a><a href="about">About</a><p>Remove header</p></nav>' },
      footer: { html: '<footer><p>Keep footer</p><p>Remove footer</p></footer>' },
      pages: [{ ...two.pages[0]!, sections: [{ key: "hero", name: "Hero", html: '<section><img src="https://invalid.test/x"><p>Repeat</p><div><p>Nested</p></div><p>Repeat</p><img src="stash:img_1" alt="Void"><p>End</p></section>' }, ...two.pages[0]!.sections.slice(1)] }, two.pages[1]!],
    });
    const old = page(id, 1), other = page(id, 1, "about.html");
    const repeats = [...old.matchAll(/<p data-stash-id="([^"]+)">Repeat<\/p>/g)].map((m) => m[1]!);
    const nested = /<div data-stash-id="([^"]+)"><p data-stash-id="([^"]+)">Nested<\/p><\/div>/.exec(old)!;
    const imgId = /<img data-stash-id="([^"]+)"[^>]*alt="Void"/.exec(old)![1]!;
    await refuse(id, [del(/<section data-stash-id="([^"]+)" data-stash-section="work"/.exec(old)![1]!)], { status: 400, extra: { code: "wrapper", opIndex: 0 } });
    await refuse(id, [del(/<header data-stash-id="([^"]+)">/.exec(old)![1]!)], { status: 400, extra: { code: "wrapper", opIndex: 0 } });
    await refuse(id, [del(/<section data-stash-section="hero" data-stash-id="([^"]+)"/.exec(old)![1]!)], { status: 422 });
    await change(id, [del(repeats[0]!), del(nested[1]!), del(imgId), del(idOf(other, "p", "Remove header"), "about"), del(idOf(old, "p", "Remove footer"))]);
    expect(page(id, 2)).toContain(`<p data-stash-id="${repeats[1]}">Repeat</p>`);
    expect(page(id, 2, "about.html")).not.toContain("Remove header");
    await clean(id);

    // Repaired / cap-hidden refuse
    const rep = await built(onePage([{ key: "a", name: "A", html: '<table><p>Moved</p><tr><td>c</td></tr></table><p>Keep</p>' }, { key: "b", name: "B", html: "<p>B</p>" }]));
    await refuse(rep, [del(idOf(page(rep, 1), "p", "Moved"))], { status: 400, extra: { code: "ambiguous" } });
    const many = await built(onePage([{ key: "a", name: "A", html: "<p>First</p>" + "<br>".repeat(5998) + "<p>Hidden</p>" }, { key: "b", name: "B", html: "<p>B</p>" }]));
    await refuse(many, [del(idOf(page(many, 1), "p", "First"))], { status: 422, extra: { code: "structure" } });

    // Ordered ops, invalidation, shared last-wins, labels, dedupe transfer
    const m = await built(two);
    const h = idOf(page(m, 1), "h1", "Hello there");
    expect((await change(m, [text(h, "Edited"), insert("<p>Price</p>", { before: "quote" }), remove("quote")])).version.note).toBe("Changed text, insert, remove_section");
    await refuse(m, [remove("hero"), text(h, "Late")], { status: 404, extra: { opIndex: 1 } });
    await refuse(m, [{ op: "section", key: "hero", html: "<p>Rep</p>" }, text(h, "Late")], { status: 404, extra: { opIndex: 1 } });
    const a = { ...insert("<p>First</p>", { before: "work" }), label: "work" } as Op;
    const b = insert("<p>Second</p>", { afterLabel: "work" });
    await change(m, [a, b]);
    for (const ops of [[a, a], [b], [b, a], [a, { ...b, page: "about" }]]) expect((await route(m, { expectRev: 3, ops })).status).toBeGreaterThanOrEqual(400);
    expect((await route(m, { expectRev: 3, ops: [a, b, { ...b, position: { at: "end", after: "work" } }] })).status).toBe(400);
    expect((await route(m, { expectRev: 1, ops: [a] })).status).toBe(409);

    const dup = await built(onePage([{ key: "a", name: "A", html: '<p id="anchor-dup">A</p>' }, { key: "b", name: "B", html: '<p id="anchor-dup">B</p>' }, { key: "c", name: "C", html: '<p id="anchor-unique">C</p>' }]));
    await refuse(dup, [move("a", { after: "b" })], { status: 422, extra: { code: "structure" } });
    await refuse(dup, [remove("a"), text(idOf(page(dup, 1), "p", "B"), "Changed")], { status: 422, extra: { code: "structure" } });
    await refuse(dup, [insert('<p id="anchor-dup">Clash</p>')], { status: 422, extra: { code: "collision" } });
    await change(dup, [move("c", { at: "start" })]);
    await clean(dup);
  });

  it("2a-5/10/16/17: bounds, concurrency races, media auth/placeholder/60-cap, scroll scrub, and byte cap", async () => {
    // Bounds & last section protection
    const full = await built({ ...SPEC, pages: [{ ...SPEC.pages[0]!, sections: Array.from({ length: 22 }, (_, i) => ({ key: `x-${i}`, name: `X ${i}`, html: "<p>Hi</p>" })) }] });
    await refuse(full, [insert('<img src="stash:img_2">')], { status: 422, extra: { code: "invalid_spec", opIndex: null } });
    for (const ops of [[], Array(51).fill(insert()), [insert("x".repeat(40001))]]) expect((await route(full, { expectRev: 1, ops })).status).toBe(400);
    await change(full, [insert(), remove("x-0")]);
    const single = await built(onePage([{ key: "a", name: "A", html: "<p>Only</p>" }]));
    await refuse(single, [remove("a"), insert()], { status: 400, extra: { opIndex: 0 } });
    await change(single, [insert(), remove("a")]);

    // Concurrency races against edit/build/restore
    for (const opp of ["edit", "build", "restore"] as const) {
      const id = await built(two);
      await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(page(id, 1), "p", "Quote"), text: "Q2" }] }, deps());
      const q = opp === "edit" ? editSiteRev(sc, id, { rev: 2, edits: [{ op: "text", page: "index", stashId: idOf(page(id, 2), "p", "Q2"), text: "Q3" }] }, deps()) : opp === "build" ? buildSiteRev(sc, id, two, { expectRev: 2, deps: deps() }) : restoreSiteRev(sc, id, { rev: 2, restoreRev: 1 }, deps());
      const res = await Promise.allSettled([change(id, [insert()], deps(), 2), q]);
      expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(res.find((r) => r.status === "rejected")).toMatchObject({ reason: { status: 409, extra: { rev: 3 } } });
      await clean(id);
    }

    // Media auth, discarded markup never read, closed run, mock placeholder refusal
    const { FIXTURES } = await import("@stash/schema/fixtures");
    const placeholder = { ...FIXTURES.image, id: "u_placeholder", provenance: { ...FIXTURES.image.provenance, generation: { jobId: "g_1", mode: "generate" as const, provider: "mock" as const, model: "m", prompt: "fixture", sourceItemIds: [] } } };
    store().putItem(placeholder);
    const idA = await built(onePage([{ key: "a", name: "A", html: '<p>A</p><img src="stash:vid_1">' }, { key: "b", name: "B", html: "<p>B</p>" }]));
    const run = "r_" + "ab".repeat(16);
    live(run, ["img_2", "img_3", placeholder.id]);
    const agent = { "x-stash-agent-run": run };
    try {
      lib.reads.length = 0;
      expect((await route(idA, { expectRev: 1, ops: [insert('<img src="stash:img_2">'), { op: "section", key: "b", html: '<video src="stash:vid_1"></video>' }] }, agent)).status).toBe(403);
      expect(lib.reads).toEqual([]);
      expect((await route(idA, { expectRev: 1, ops: [insert(`<img src="stash:${placeholder.id}">`)] }, agent)).status).toBe(403);
      const ok = await route(idA, { expectRev: 1, ops: [{ op: "section", key: "b", html: '<img src="stash:never-read">' }, insert('<img src="stash:img_2">'), { op: "section", key: "b", html: '<img src="stash:img_3">' }] }, agent);
      expect(ok.status).toBe(200);
      expect(new Set(lib.reads.map((r) => r.itemId))).toEqual(new Set(["img_2", "img_3"]));
      const rObj = agentGlobals().runs.get(run)!;
      rObj.refreshSources = async () => { rObj.sourceItemIds.add("img_4"); rObj.closed = true; };
      expect((await route(idA, { expectRev: 2, ops: [insert('<img src="stash:img_4">')] }, agent)).status).toBe(403);
    } finally { agentGlobals().runs.delete(run); }

    // 60-image cap & missing removed binding needs no rebind
    const idCap = await built(onePage([{ key: "a", name: "A", html: Array.from({ length: 59 }, (_, i) => `<img src="stash:img_${i + 1}">`).join("") }, { key: "b", name: "B", html: '<img src="stash:img_60">' }]));
    await refuse(idCap, [insert('<img src="stash:img_61">')], { status: 422 });
    await change(idCap, [remove("b"), insert('<img src="stash:img_61"><img src="stash:img_61">')]);
    const lost = Object.values(JSON.parse(page(idCap, 2, "provenance.json")).bindings.media).find((v) => typeof v === "string" && page(idCap, 2).includes(`src="media/${v}"`)) as string;
    rmSync(join(mediaDir(idCap), lost));
    const rCount = reads();
    await change(idCap, [remove("a")], deps({ authorized: [] }));
    expect(reads()).toBe(rCount);

    // Scroll insert scrub encode, missing scrub rebind, and byte cap before resolver/encoder
    const film = '<section data-sc-act="scrub" data-sc-span="3"><div data-sc-stage class="sc-stage"><img class="sc-stage__poster" src="stash:vid_1"><video data-sc-scrub muted playsinline src="stash:vid_1"></video></div></section>';
    const idSc = await built(onePage([{ key: "a", name: "A", html: "<p>A</p>" }, { key: "b", name: "B", html: "<p>B</p>" }], { mode: "scroll" } as never));
    encodes = 0;
    await change(idSc, [insert(film)]);
    expect(encodes).toBe(1);
    const enc = mediaFileName({ itemId: "vid_1", part: null }, join(src, "scrub.mp4"));
    rmSync(join(mediaDir(idSc), enc));
    await refuse(idSc, [move("b", { at: "end" })], { status: 409, extra: { code: "media_missing", opIndex: null } });
    await change(idSc, [move("b", { at: "end" })], deps({ authorized: ["vid_1"] }));
    expect(encodes).toBe(2);

    const idBytes = await built(onePage([{ key: "a", name: "A", html: '<img src="stash:img_1">' }], { mode: "scroll" } as never));
    const provB = JSON.parse(page(idBytes, 1, "provenance.json"));
    writeFileSync(join(mediaDir(idBytes), Object.values(provB.bindings.media)[0] as string), Buffer.alloc(15000, 1));
    const noRes = vi.fn(() => { throw Error("no"); });
    await expect(writeSiteChange({ spec: provB.spec, bindings: provB.bindings, current: [{ path: "index", title: "Home", file: "index.html", html: page(idBytes, 1) }], ops: [insert(film)], outDir: join(dir, idBytes + "-over"), mediaDir: mediaDir(idBytes), newMediaDir: join(dir, idBytes + "-over/.m"), fonts: [], defaultFont: null, resolveMedia: noRes, encodeScrub: noRes, maxBytes: 10000 })).rejects.toThrow(/byte limit/);
    expect(noRes).not.toHaveBeenCalled();
  });

  it("2a-8/13/15/B1/N1: legacy bases, history count, key slugs, anchor invariants, and corrupt JSON row", async () => {
    for (const name of ["old-header-edit", "old-canvas"] as const) {
      const id = loadLegacy(name);
      await refuse(id, [insert()], { status: 409, extra: { code: "needs_rebuild", opIndex: null } });
    }
    const lift = loadLegacy("old-edit");
    await change(lift, [insert("<p>New</p>", { after: "hero" })]);
    expect(page(lift, 3)).toContain("Hello edited");
    await clean(lift);

    // History count & corrupt JSON row
    expect(targetedChangesSinceBuild([], 2)).toBeNull();
    for (const fromRev of [null, 2, 3]) expect(targetedChangesSinceBuild([{ rev: 2, kind: "restore", fromRev }], 2)).toBeNull();
    expect(targetedChangesSinceBuild(Array.from({ length: 501 }, (_, i) => ({ rev: i + 1, kind: i === 0 ? "build" : "edit", fromRev: null })), 501)).toBeNull();
    const idH = await built(two);
    await change(idH, [insert()]);
    await change(idH, [insert("<p>Two</p>")]);
    store().prepare("UPDATE make_versions SET json = ? WHERE workspace_id = :workspace AND make_id = ? AND rev = ?").run("not JSON", idH, 2);
    expect([state(idH).versions.map((v) => v.rev), editsSinceBuild(state(idH))]).toEqual([[3, 1], null]);
    await expect(buildSiteRev(sc, idH, { ...two, title: "Diff" }, { expectRev: 3, agent: true, deps: deps() })).rejects.toMatchObject({ status: 409, extra: { code: "history_incomplete" } });

    // Key slugs & duplicate key protection
    const name80 = "x".repeat(80), key36 = "x".repeat(36);
    const idK = await built(onePage([{ key: "a", name: "A", html: "<p>A</p>" }, { key: key36, name: name80, html: "<p>Old</p>" }]));
    await change(idK, [remove(key36), { ...insert(), name: name80 } as Op, { ...insert(), name: name80 } as Op]);
    expect(state(idK).spec!.pages[0]!.sections.map((s) => s.key)).toEqual(["a", `${key36}-2`, `${key36}-3`]);

    // B1 anchor invariants: insert + replace combinations & late divergence refusal
    const pIns: Op = { op: "insert", page: "index", name: "Pricing", html: "<p>Inserted</p>", position: { at: "end" } };
    const pRep: Op = { op: "section", key: "x", name: "Pricing", html: "<h2>Two</h2><p>roots</p>" };
    for (const [ops, expected] of [
      [[pIns, pRep], ["pricing", "y", "pricing-2"]],
      [[pRep, pIns], ["pricing", "y", "pricing-2"]],
      [[pIns, pIns, pRep], ["pricing", "y", "pricing-2", "pricing-2-2"]],
    ] as const) {
      const id = await built(onePage([{ key: "x", name: "X", html: "<section><p>One</p></section>" }, { key: "y", name: "Y", html: "<p>Y</p>" }]));
      await change(id, [...ops]);
      const stored = JSON.parse(page(id, 2, "provenance.json")).spec.pages[0].sections as { key: string; anchor: string }[];
      expect(stored.map((s) => s.anchor)).toEqual(expected);
      await clean(id, 2);
    }
    const idInv = await built(onePage([{ key: "x", name: "X", html: "<section><p>One</p></section>" }, { key: "y", name: "Y", html: "<p>Y</p>" }]));
    const provI = JSON.parse(page(idInv, 1, "provenance.json"));
    const target = join(dir, idInv + "-inv");
    await expect(writeSiteChange({
      spec: provI.spec, bindings: provI.bindings, current: [{ path: "index", title: "Home", file: "index.html", html: page(idInv, 1) }],
      ops: [pRep, pIns], outDir: target, mediaDir: mediaDir(idInv), newMediaDir: join(target, ".m"), fonts: [], defaultFont: null, resolveMedia: () => null,
      prepareResources: async (cand, bindings) => { cand.pages[0]!.sections.find((s) => s.key === "pricing")!.anchor = "pricing"; return { bindings, fonts: [], resolveMedia: () => null }; },
    })).rejects.toMatchObject({ code: "structure", opIndex: 1 });
    expect(existsSync(target)).toBe(false);
  });
});
