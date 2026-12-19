// @vitest-environment node
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempStore } from "../../agent/server/helpers";
import { fixtureScope } from "../../fixture-store";
import { loadLegacyFixture, type LegacyFixtureName } from "./legacy-fixtures";
import { BASE, expectFullSiteRender, idOf, initLibrary, jsonBody, jsonInit, liveRun, routeCtx } from "./server-helpers";

const dir = tempStore("site-s3b1");
initLibrary(dir);
const { getStore, MakeStore, makePath } = await import("@stash/data");
const { buildSite, sectionRange } = await import("@stash/maker/site");
const { buildSiteRev, editSiteRev, rebuildSectionRev, restoreSiteRev, siteState } = await import("@/maker/site/service");
const { siteTailwindDir } = await import("@/maker/site/paths");
const { agentGlobals } = await import("@/agent-server/state");
const buildRoute = await import("@/app/api/makes/[makeId]/site/build/route");
const editRoute = await import("@/app/api/makes/[makeId]/site/edit/route");

const src = join(dir, "src");
mkdirSync(src, { recursive: true });
const files: Record<string, string> = { img_1: join(src, "img.jpg"), img_2: join(src, "img2.jpg"), vid_1: join(src, "vid.mp4") };
writeFileSync(files.img_1!, "fake-jpeg-bytes-v1");
writeFileSync(files.img_2!, "second-image-bytes");
writeFileSync(files.vid_1!, "fake-mp4-bytes-v1");
writeFileSync(join(src, "scrub.mp4"), "fake-scrub-video");
writeFileSync(join(src, "scrub-poster.jpg"), "fake-scrub-poster");
writeFileSync(join(src, "font.woff2"), "fake-font-bytes");

let resolved = 0, fontReads = 0, n = 0;
const deps = (extra: Record<string, unknown> = {}) => ({
  resolveMedia: (ref: { itemId: string }, _f: unknown, _s: unknown, slot?: string) => {
    resolved++;
    const f = files[ref.itemId];
    return !f ? null : slot === "image" && f.endsWith(".mp4") ? { file: files.img_1!, bytes: 18 } : { file: f, bytes: readFileSync(f).length };
  },
  resolveFonts: (ids: readonly string[]) => {
    fontReads++;
    return { fonts: ids.map((itemId) => ({ itemId, family: "Testa", files: [{ file: join(src, "font.woff2"), format: "woff2", style: "normal", variable: true }] })), warnings: [] };
  },
  defaultFontFile: null,
  encodeScrub: async () => ({ video: join(src, "scrub.mp4"), poster: join(src, "scrub-poster.jpg") }),
  ...extra,
}) as never;

const sc = fixtureScope("c_s3b1");
const store = () => getStore(sc);
const newMake = () => new MakeStore(store()).ensure({ canvasId: "c_s3b1", frameId: `f_s3b1_${++n}`, makeType: "site", title: "Studio" }).id;
const page = (id: string, rev: number, file = "index.html") => readFileSync(join(makePath(id, `site/r${rev}`).abs, file), "utf8");
const css = (id: string, rev: number) => page(id, rev, "styles.css");
const mediaDir = (id: string) => makePath(id, "site/media").abs;
const state = (id: string) => siteState(id, store());
const loadFixture = (name: LegacyFixtureName) => { const id = newMake(); loadLegacyFixture(store(), id, makePath(id, "site").abs, name); return id; };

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
async function built(spec: unknown = SPEC) {
  const id = newMake();
  await buildSiteRev(sc, id, spec as never, { expectRev: 0, deps: deps() });
  return id;
}

describe("S3b-1 done checks", () => {
  it("1-3: Build again keeps edits, only touched fragments change, and every rev matches a clean full render", async () => {
    const id1 = await built();
    const v1 = page(id1, 1);
    await editSiteRev(sc, id1, {
      rev: 1, edits: [
        { op: "text", page: "index", stashId: idOf(v1, "h1", "Hello there"), text: "Hello edited" },
        { op: "attr", page: "index", stashId: /<a data-stash-id="(s[0-9a-z]+)" href="https:\/\/example.com\/"/.exec(v1)![1]!, name: "href", value: "https://example.org/" },
        { op: "attr", page: "index", stashId: /<img data-stash-id="(s[0-9a-z]+)"/.exec(v1)![1]!, name: "alt", value: "A new alt" },
      ],
    }, deps());
    await buildSiteRev(sc, id1, state(id1).spec!, { expectRev: 2, deps: deps() });
    const v3 = page(id1, 3);
    expect(v3).toContain(">Hello edited</h1>");
    expect(v3).toContain('href="https://example.org/"');
    expect(v3).toContain('alt="A new alt"');

    const id2 = await built();
    const r1 = { index: page(id2, 1), about: page(id2, 1, "about.html") };
    await editSiteRev(sc, id2, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(r1.index, "p", "Work text"), text: "New work" }] }, deps());
    expect([page(id2, 2), page(id2, 2, "about.html"), css(id2, 2)]).toEqual([r1.index.replace(">Work text<", ">New work<"), r1.about, css(id2, 1)]);
    await rebuildSectionRev(sc, id2, { rev: 2, key: "hero", html: `<section class="py-24"><h1 class="text-7xl">New hero</h1></section>` }, deps());
    const outside = (h: string) => { const r = sectionRange(h, "hero")!; return h.slice(0, r.start) + h.slice(r.end); };
    expect(outside(page(id2, 3))).toBe(outside(page(id2, 2)));
    expect(page(id2, 3, "about.html")).toBe(page(id2, 2, "about.html"));
    await editSiteRev(sc, id2, { rev: 3, edits: [{ op: "text", page: "index", stashId: idOf(page(id2, 3), "a", "About"), text: "About us" }] }, deps());
    expect(page(id2, 4)).toBe(page(id2, 3).replace(">About</a>", ">About us</a>"));
    expect(page(id2, 4, "about.html")).toBe(page(id2, 3, "about.html").replace(">About</a>", ">About us</a>"));

    // Clean full render equivalence for all revs
    for (const [id, rev] of [[id1, 1], [id1, 2], [id1, 3], [id2, 1], [id2, 2], [id2, 3], [id2, 4]] as [string, number][]) {
      await expectFullSiteRender({
        id, rev, revDir: makePath(id, `site/r${rev}`).abs, mediaDir: mediaDir(id),
        make: { rev, spec: JSON.parse(page(id, rev, "provenance.json")).spec }, buildSite, tailwindDir: siteTailwindDir(),
      });
    }
  });

  it("4, 7 & ruling 2: per-fragment warnings, atomic refusals/no-op, and accurate element map past dropped/unwrapped nodes", async () => {
    const idW = await built({
      ...SPEC, header: undefined, footer: undefined,
      pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<section><h1>Hi</h1><blink>x</blink></section>` }, { key: "work", name: "Work", html: `<p>Work</p><marquee>y</marquee>` }] }],
    });
    const editW = await editSiteRev(sc, idW, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(page(idW, 1), "h1", "Hi"), text: "Hello" }] }, deps());
    expect(editW.version.warnings).toEqual(expect.arrayContaining(["Hero: unwrapped <blink>", "Work: unwrapped <marquee>"]));
    const repW = await rebuildSectionRev(sc, idW, { rev: 2, key: "hero", html: `<section><h1>Clean</h1></section>` }, deps());
    expect(repW.version.warnings).toContain("Work: unwrapped <marquee>");
    expect(repW.version.warnings).not.toContain("Hero: unwrapped <blink>");

    // Stale, refused, no-op leave nothing behind
    const id = await built();
    const snap = () => ({ rev: state(id).rev, versions: state(id).versions.length, revs: readdirSync(makePath(id, "site").abs).sort(), media: readdirSync(mediaDir(id)).sort() });
    const before = snap();
    await expect(editSiteRev(sc, id, { rev: 0, edits: [{ op: "text", page: "index", stashId: idOf(page(id, 1), "h1", "Hello there"), text: "x" }] }, deps())).rejects.toMatchObject({ status: 409 });
    await expect(rebuildSectionRev(sc, id, { rev: 1, key: "hero", html: `<section><h2 id="anchor-work">Clash</h2><img src="stash:img_2" alt="two"></section>` }, deps())).rejects.toMatchObject({ status: 422 });
    expect((await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(page(id, 1), "h1", "Hello there"), text: "Hello there" }] }, deps())).version.rev).toBe(1);
    expect(snap()).toEqual(before);

    // Element map past dropped image + unwrapped tag; repaired parse refuses
    const idM = await built({
      ...SPEC, header: undefined, footer: undefined,
      pages: [{ path: "index", title: "Home", sections: [{ key: "a", name: "A", html: `<p>Lead</p><img src="stash:no_such_item" alt="gone"><blink><p>Inside</p></blink><p>Target</p>` }, { key: "b", name: "B", html: `<p>One<div>Two</div></p>` }] }],
    });
    const m1 = page(idM, 1);
    const outM = await editSiteRev(sc, idM, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(m1, "p", "Target"), text: "Target edited" }, { op: "text", page: "index", stashId: idOf(m1, "p", "Inside"), text: "Inside edited" }] }, deps());
    expect(outM.state.spec!.pages[0]!.sections[0]!.html).toBe(`<p>Lead</p><img src="stash:no_such_item" alt="gone"><blink><p>Inside edited</p></blink><p>Target edited</p>`);
    await expect(editSiteRev(sc, idM, { rev: 2, edits: [{ op: "text", page: "index", stashId: /<p data-stash-id="(s[0-9a-z]+)">One<\/p>/.exec(page(idM, 2))![1]!, text: "Uno" }] }, deps())).rejects.toMatchObject({ status: 400, extra: { code: "ambiguous" } });
  });

  it("5 & rulings 4-5: pinned media/fonts never re-read; missing files require authorization", async () => {
    const mediaOf = (h: string) => [...h.matchAll(/src="(media\/[^"]+)"/g)].map((m) => m[1]);
    const id = await built();
    const old = mediaOf(page(id, 1));
    writeFileSync(files.img_1!, "fake-jpeg-bytes-v2");
    try {
      resolved = 0;
      await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(page(id, 1), "p", "Intro text"), text: "Intro edited" }] }, deps());
      await buildSiteRev(sc, id, state(id).spec!, { expectRev: 2, deps: deps() });
      await rebuildSectionRev(sc, id, { rev: 3, key: "hero", html: `<section class="p-4"><h1>Kept</h1><img src="stash:img_1" alt="Hero"></section>` }, deps());
      expect([mediaOf(page(id, 4)), resolved]).toEqual([old, 0]);
    } finally { writeFileSync(files.img_1!, "fake-jpeg-bytes-v1"); }

    const id2 = await built();
    const name = mediaOf(page(id2, 1))[0]!.slice("media/".length);
    rmSync(join(mediaDir(id2), name));
    const edit = { rev: 1, edits: [{ op: "text" as const, page: "index", stashId: idOf(page(id2, 1), "p", "Intro text"), text: "Intro edited" }] };
    resolved = 0;
    await expect(editSiteRev(sc, id2, edit, deps())).rejects.toMatchObject({ status: 409, extra: { code: "media_missing" } });
    expect(resolved).toBe(0);
    const run = "r_" + "4".repeat(32);
    agentGlobals().runs.set(run, liveRun(run, "canvas:c_s3b1", ["other"]) as never);
    try { expect((await editRoute.POST(new Request(`${BASE}/x`, jsonInit(edit, { "x-stash-agent-run": run })), routeCtx(id2))).status).toBe(403); }
    finally { agentGlobals().runs.delete(run); }
    expect((await editSiteRev(sc, id2, edit, deps({ authorized: ["img_1"] }))).version.rev).toBe(2);

    // Unbound / missing fonts require authorization
    const idF = await built({ ...SPEC, fontItemIds: ["font_1"] });
    const provPath = join(makePath(idF, "site/r1").abs, "provenance.json");
    const rawProv = JSON.parse(readFileSync(provPath, "utf8")) as Record<string, unknown>;
    delete rawProv.bindings;
    writeFileSync(provPath, JSON.stringify(rawProv));
    const fEdit = { rev: 1, edits: [{ op: "text" as const, page: "index", stashId: idOf(page(idF, 1), "p", "Intro text"), text: "E1" }] };
    fontReads = 0;
    await expect(editSiteRev(sc, idF, fEdit, deps())).rejects.toMatchObject({ status: 403, extra: { code: "needs_authorization" } });
    expect(fontReads).toBe(0);
    expect((await editSiteRev(sc, idF, fEdit, deps({ authorized: ["font_1"] }))).version.rev).toBe(2);
    for (const f of readdirSync(mediaDir(idF))) if (f.startsWith("f-")) rmSync(join(mediaDir(idF), f));
    const fEdit2 = { rev: 2, edits: [{ op: "text" as const, page: "index", stashId: idOf(page(idF, 2), "p", "E1"), text: "E2" }] };
    await expect(editSiteRev(sc, idF, fEdit2, deps())).rejects.toMatchObject({ status: 403, extra: { code: "needs_authorization" } });
    expect((await editSiteRev(sc, idF, fEdit2, deps({ authorized: ["font_1"] }))).version.rev).toBe(3);
  });

  it("6, 8, 9: legacy lift & restore specSync, plus agent build_site guards", async () => {
    // old-build + restore specSync
    const ob = loadFixture("old-build");
    const obOut = await editSiteRev(sc, ob, { rev: 1, edits: [{ op: "text", page: "about", stashId: idOf(page(ob, 1, "about.html"), "p", "We are a team."), text: "We grew." }] }, deps());
    expect(obOut.version).toMatchObject({ rev: 2, specSync: true });
    expect((await restoreSiteRev(sc, ob, { rev: 2, restoreRev: 1 }, deps())).version.specSync).toBeUndefined();
    expect((await restoreSiteRev(sc, ob, { rev: 3, restoreRev: 2 }, deps())).version.specSync).toBe(true);

    // old-edit lifts 2 earlier edits; Build again drops un-lifted edits
    const oe = loadFixture("old-edit");
    const oeOut = await editSiteRev(sc, oe, { rev: 2, edits: [{ op: "text", page: "index", stashId: idOf(page(oe, 2), "p", "Work text"), text: "Work edited" }] }, deps());
    expect(oeOut.version.note).toContain("2 earlier hand edits kept");
    for (const t of ["Hello edited", "We are a small team.", "Work edited"]) expect(JSON.stringify(oeOut.state.spec)).toContain(t);
    const oe2 = loadFixture("old-edit");
    const oeState = state(oe2);
    expect((await buildRoute.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: oeState.spec, expectRev: oeState.rev })), routeCtx(oe2))).status).toBe(200);
    expect(page(oe2, oeState.rev + 1)).not.toContain("Hello edited");

    // old-header-edit & old-restore-no-spec refuse in-place edit, then rebuild to specSync
    for (const name of ["old-header-edit", "old-restore-no-spec"] as const) {
      const id = loadFixture(name);
      const before = state(id);
      const target = /<p data-stash-id="(s[0-9a-z]+)">([^<]+)<\/p>/.exec(page(id, before.rev))![1]!;
      await expect(editSiteRev(sc, id, { rev: before.rev, edits: [{ op: "text", page: "index", stashId: target, text: "Changed" }] }, deps())).rejects.toMatchObject({ status: 409, extra: { code: "needs_rebuild", state: "This version cannot be edited in place" } });
      expect((await buildRoute.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: before.spec, expectRev: before.rev })), routeCtx(id))).status).toBe(200);
      expect((await editSiteRev(sc, id, { rev: before.rev + 1, edits: [{ op: "text", page: "about", stashId: idOf(page(id, before.rev + 1, "about.html"), "h2", "Team"), text: "Changed" }] }, deps())).version.specSync).toBe(true);
    }

    // old-canvas & old-scroll lift cleanly
    const oc = loadFixture("old-canvas");
    const oc1 = page(oc, 1);
    const ocOut = await editSiteRev(sc, oc, { rev: 1, edits: [{ op: "text", page: "index", stashId: /<([a-z0-9]+) data-stash-id="(s[0-9a-z]+)"[^>]*>Big title<\/\1>/.exec(oc1)![2]!, text: "Bigger title" }] }, deps());
    expect(page(oc, ocOut.version.rev)).toBe(oc1.replace(">Big title<", ">Bigger title<"));
    const os = loadFixture("old-scroll");
    resolved = 0;
    await editSiteRev(sc, os, { rev: 2, edits: [{ op: "text", page: "index", stashId: idOf(page(os, 2), "h2", "After the film"), text: "After it" }] }, deps());
    expect(resolved).toBe(0);

    // Check 8: agent build_site expectRev & targeted-change protection
    const run = "r_" + "8".repeat(32);
    const agent = { "x-stash-agent-run": run };
    const plain = { ...SPEC, header: undefined, footer: undefined, pages: [{ path: "index", title: "Home", sections: [{ key: "a", name: "A", html: "<p>One</p>" }] }] };
    const other = { ...plain, pages: [{ ...plain.pages[0]!, sections: [{ key: "a", name: "A", html: "<p>Another</p>" }] }] };
    agentGlobals().runs.set(run, liveRun(run, "canvas:c_s3b1") as never);
    try {
      const id = newMake();
      expect((await buildRoute.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: plain, expectRev: 0 })), routeCtx(id))).status).toBe(200);
      expect((await buildRoute.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: other }, agent)), routeCtx(id))).status).toBe(409);
      expect((await buildRoute.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: other, expectRev: 1 }, agent)), routeCtx(id))).status).toBe(200);
      expect((await editRoute.POST(new Request(`${BASE}/x`, jsonInit({ rev: 2, edits: [{ op: "text", page: "index", stashId: idOf(page(id, 2), "p", "Another"), text: "Edited" }] })), routeCtx(id))).status).toBe(200);
      const ref = await buildRoute.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: plain, expectRev: 3 }, agent)), routeCtx(id));
      expect(ref.status).toBe(409);
      expect((await jsonBody(ref)).code).toBe("has_targeted_changes");
      expect((await buildRoute.POST(new Request(`${BASE}/x`, jsonInit({ source: "spec", spec: state(id).spec, expectRev: 3 }, agent)), routeCtx(id))).status).toBe(200);
    } finally { agentGlobals().runs.delete(run); }
  });
});
