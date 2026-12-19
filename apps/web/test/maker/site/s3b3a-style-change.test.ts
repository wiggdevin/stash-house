// @vitest-environment node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SiteChangeRequestSchema, targetedChangesSinceBuild, type SiteSpec, type SiteWriteOp } from "@stash/schema";
import { describe, expect, it, vi } from "vitest";
import { tempStore } from "../../agent/server/helpers";
import { fixtureScope } from "../../fixture-store";
import { loadLegacyFixture, type LegacyFixtureName } from "./legacy-fixtures";
import { BASE, expectFullSiteRender, initLibrary, jsonInit, liveRun, routeCtx, siteSnapshot } from "./server-helpers";

const lib = vi.hoisted(() => ({ images: {} as Record<string, string>, fonts: {} as Record<string, string>, mediaReads: [] as { id: string; part: string | null; strict: boolean }[], fontReads: [] as string[][] }));
vi.mock("@/maker/site/resolve", async (orig) => ({
  ...(await orig<object>()),
  resolveSiteMedia: (ref: { itemId: string; part: string | null }, _f: unknown, _s: unknown, _slot: string, strict = false) => {
    lib.mediaReads.push({ id: ref.itemId, part: ref.part, strict });
    const f = lib.images[ref.itemId];
    return f ? { file: f, bytes: readFileSync(f).length } : null;
  },
  resolveSiteFonts: (ids: readonly string[]) => {
    lib.fontReads.push([...ids]);
    return { fonts: ids.flatMap((id) => (lib.fonts[id] ? [{ itemId: id, family: id, files: [{ file: lib.fonts[id], format: "woff2", style: "normal", variable: true }] }] : [])), warnings: [] };
  },
}));

const dir = tempStore("s3b3a-change");
initLibrary(dir);
for (let i = 1; i <= 61; i++) { const f = join(dir, `img_${i}.png`); lib.images[`img_${i}`] = f; writeFileSync(f, `image ${i}`); }
for (const id of ["font_a", "font_b", "font_c"]) { const f = join(dir, `${id}.woff2`); lib.fonts[id] = f; writeFileSync(f, id); }

const { getStore, MakeStore, makePath } = await import("@stash/data");
const { buildSiteRev, changeSiteRev, restoreSiteRev, siteState } = await import("@/maker/site/service");
const { buildSite, findByStashId } = await import("@stash/maker/site");
const { siteTailwindDir } = await import("@/maker/site/paths");
const { agentGlobals } = await import("@/agent-server/state");
const route = await import("@/app/api/makes/[makeId]/site/change/route");

const scope = fixtureScope("c_style");
const store = getStore(scope);
let n = 0;
const noDefault = { defaultFontFile: null };
const SPEC: SiteSpec = {
  title: "Studio", lang: "en", mode: "static", palette: ["#111111", "#222222"], fontItemIds: [],
  pages: [{
    path: "index", title: "Home", sections: [
      { key: "hero", name: "Hero", html: '<section class="bg-p1"><h1 class="text-5xl md:text-7xl text-[#123456]">Heading</h1><p>Copy</p><img src="stash:img_1" alt="Original alt"></section>' },
      { key: "other", name: "Other", html: '<section><p>Keep me</p><img src="stash:img_3" alt="Other alt"><blockquote>Remove quote</blockquote></section>' },
    ],
  }],
};
async function built(spec = SPEC, withDefault = false) {
  const id = new MakeStore(store).ensure({ canvasId: "c_style", frameId: `f_style_${++n}`, makeType: "site", title: "Studio" }).id;
  await buildSiteRev(scope, id, spec, { expectRev: 0, deps: { ...(withDefault ? {} : noDefault), authorized: [...spec.fontItemIds, ...Object.keys(lib.images), "missing"] } });
  lib.mediaReads.length = 0; lib.fontReads.length = 0;
  return id;
}
const siteDir = (id: string) => makePath(id, "site").abs;
const file = (id: string, rev: number, name: string) => readFileSync(join(siteDir(id), `r${rev}`, name), "utf8");
const prov = (id: string, rev: number) => JSON.parse(file(id, rev, "provenance.json"));
const stashId = (id: string, rev: number, tag: string, nth = 0) => [...file(id, rev, "index.html").matchAll(new RegExp(`<${tag}[^>]*data-stash-id="([^"]+)"`, "g"))][nth]![1]!;
const snap = (id: string) => siteSnapshot((m) => new MakeStore(store).get(m), (m) => siteState(m, store).versions, siteDir(id), id);
const fullRender = (id: string, rev: number) => expectFullSiteRender({
  id, rev, revDir: join(siteDir(id), `r${rev}`), mediaDir: join(siteDir(id), "media"),
  make: new MakeStore(store).get(id)!, buildSite, tailwindDir: siteTailwindDir(),
});
async function post(id: string, raw: unknown, run?: string) {
  const res = await route.POST(new Request(`${BASE}/api/makes/${id}/site/change`, jsonInit(raw, run ? { "x-stash-agent-run": run } : {})), routeCtx(id));
  return { status: res.status, body: await res.json() };
}
const RUN = "r_" + "e8".repeat(16);
const live = (sources: string[]) => agentGlobals().runs.set(RUN, liveRun(RUN, "canvas:c_style", sources, scope) as never);
async function rejectRoute(id: string, raw: unknown, status: number, extra: Record<string, unknown>, runId?: string) {
  const before = snap(id);
  const res = await post(id, raw, runId);
  expect(res.status).toBe(status);
  expect(res.body).toMatchObject(extra);
  expect(snap(id)).toEqual(before);
}
const cls = (id: string, add: string[], remove?: string[], rev = 1): SiteWriteOp => ({ op: "class", page: "index", stashId: stashId(id, rev, "h1"), add, remove });
const img = (id: string, src: string, nth = 0, rev = 1): SiteWriteOp => ({ op: "media", page: "index", stashId: stashId(id, rev, "img", nth), src });

describe("S3b-3a style, font, palette & media change transactions", () => {
  it("handles mixed batch with auth/conflict refusals, exact bindings, full render, rebuild and restore", async () => {
    const id = await built();
    await changeSiteRev(scope, id, {
      expectRev: 1, ops: [
        { op: "text", page: "index", stashId: stashId(id, 1, "p", 1), text: "Earlier edit" },
        { op: "attr", page: "index", stashId: stashId(id, 1, "img", 1), name: "alt", value: "Earlier alt" },
        { op: "remove_element", page: "index", stashId: stashId(id, 1, "blockquote") },
      ],
    }, noDefault);
    await fullRender(id, 2);
    const ops: SiteWriteOp[] = [
      { op: "text", page: "index", stashId: stashId(id, 2, "p"), text: "Changed copy" },
      cls(id, ["text-6xl", "md:text-8xl"], ["text-5xl", "md:text-7xl"], 2),
      { op: "palette", colors: ["#ABCDEF"], recolor: [{ from: "#123456", to: "#654321" }] },
      img(id, "stash:img_2#assets[0]", 0, 2),
    ];
    live(["img_2"]);
    try {
      await rejectRoute(id, { expectRev: 2, ops: [...ops.slice(0, 3), img(id, "stash:missing", 0, 2)] }, 403, { code: "source_not_found", opIndex: null }, RUN);
      expect(lib.mediaReads).toEqual([]);
      live(["missing", "img_2"]);
      await rejectRoute(id, { expectRev: 2, ops: [...ops.slice(0, 3), img(id, "stash:missing", 0, 2)] }, 400, { code: "bad_value", opIndex: 3 }, RUN);
      await rejectRoute(id, { expectRev: 2, ops: [ops[3], cls(id, ["text-6xl"], undefined, 2)] }, 422, { code: "class_conflict", opIndex: 1 }, RUN);
      await rejectRoute(id, { expectRev: 2, ops: [ops[3], { op: "palette", recolor: [{ from: "#CCCCCC", to: "#FFFFFF" }] }] }, 422, { code: "no_effect", opIndex: 1 }, RUN);
      const before = prov(id, 2);
      const r = await post(id, { expectRev: 2, ops }, RUN);
      expect(r.status).toBe(200);
      expect(r.body.version).toMatchObject({ rev: 3, kind: "edit", note: "Changed text, class, palette, media" });
      expect(targetedChangesSinceBuild(siteState(id, store).versions, 3)).toBe(2);
      await fullRender(id, 3);
      const p = prov(id, 3);
      const newName = p.bindings.media["img_2#assets[0]@image"];
      expect(p.bindings.media["img_1#@image"]).toBeUndefined();
      expect(p.bindings.media["img_3#@image"]).toBe(before.bindings.media["img_3#@image"]);
      expect(readFileSync(join(siteDir(id), "media", newName), "utf8")).toBe("image 2");
      expect(lib.mediaReads).toContainEqual({ id: "img_2", part: "assets[0]", strict: true });
      expect(findByStashId(file(id, 3, "index.html"), stashId(id, 2, "img"))!.attrs.find((a) => a.name === "src")?.value).toBe(`media/${newName}`);

      lib.mediaReads.length = 0;
      await buildSiteRev(scope, id, p.spec, { expectRev: 3, deps: noDefault });
      await fullRender(id, 4);
      expect(file(id, 4, "styles.css")).toBe(file(id, 3, "styles.css"));
      expect(lib.mediaReads).toEqual([]);
      await restoreSiteRev(scope, id, { rev: 4, restoreRev: 2 }, noDefault);
      await fullRender(id, 5);
      expect(prov(id, 5).bindings).toEqual(before.bindings);
    } finally { agentGlobals().runs.delete(RUN); }
  });

  it("keeps pinned font faces on reorder/class-only writes and authorizes only fresh font sources", async () => {
    const id = await built({ ...SPEC, fontItemIds: ["font_a", "font_b"] }, true);
    const before = prov(id, 1), beforePage = file(id, 1, "index.html");
    await rejectRoute(id, { expectRev: 1, ops: [{ op: "fonts", itemIds: ["font_a", "font_b"] }] }, 422, { code: "no_effect", opIndex: 0 });
    live([]);
    try {
      await rejectRoute(id, { expectRev: 1, ops: [{ op: "fonts", itemIds: ["font_b", "font_c"] }] }, 403, { code: "source_not_found", opIndex: null }, RUN);
      await expect(changeSiteRev(scope, id, { expectRev: 1, ops: [{ op: "fonts", itemIds: ["font_b", "font_c"] }] }, { ...noDefault, authorized: [] })).rejects.toMatchObject({ status: 403, extra: { code: "needs_authorization" } });
      expect((await post(id, { expectRev: 1, ops: [{ op: "fonts", itemIds: ["font_b", "font_a"] }] }, RUN)).status).toBe(200);
      expect(lib.fontReads).toEqual([]);
      await fullRender(id, 2);
      expect(file(id, 2, "index.html")).toBe(beforePage);
      live(["font_c", "img_2"]);
      await rejectRoute(id, { expectRev: 2, ops: [{ op: "fonts", itemIds: ["img_2"] }] }, 400, { code: "bad_value", opIndex: 0 }, RUN);
      lib.fontReads.length = 0;
      writeFileSync(lib.fonts.font_b!, "changed source");
      expect((await post(id, { expectRev: 2, ops: [{ op: "fonts", itemIds: ["font_b", "font_c"] }] }, RUN)).status).toBe(200);
      expect(lib.fontReads).toEqual([["font_c"]]);
      await fullRender(id, 3);
      const p = prov(id, 3);
      expect(p.bindings.fonts.itemIds).toEqual(["font_b", "font_c"]);
      expect(p.madeFrom).toContainEqual({ itemId: "font_c", part: null, role: "font" });
      await restoreSiteRev(scope, id, { rev: 3, restoreRev: 1 }, noDefault);
      expect(file(id, 4, "styles.css")).toBe(file(id, 1, "styles.css"));
      await fullRender(id, 4);
    } finally { agentGlobals().runs.delete(RUN); }

    // Class-only write keeps exact fonts/media without fresh reads
    const id2 = await built({ ...SPEC, fontItemIds: ["font_a", "font_b"] }, true);
    const b2 = prov(id2, 1);
    expect((await post(id2, { expectRev: 1, ops: [cls(id2, ["text-6xl", "md:text-8xl"], ["text-5xl", "md:text-7xl"])] })).status).toBe(200);
    await fullRender(id2, 2);
    expect([prov(id2, 2).bindings, prov(id2, 2).madeFrom, lib.fontReads, lib.mediaReads]).toEqual([b2.bindings, b2.madeFrom, [], []]);
    expect(file(id2, 1, "styles.css")).not.toBe(file(id2, 2, "styles.css"));
  });

  it("enforces schema/size bounds, 60-image cap, media slot pinning, and legacy liftability", async () => {
    const id = await built();
    const ops: SiteWriteOp[] = [cls(id, ["text-red-500"]), { op: "palette", colors: ["#ABCDEF"] }, { op: "fonts", itemIds: ["font_a"] }, img(id, "stash:img_2")];
    expect((await post(id, { expectRev: 1, ops: [{ op: "palette", colors: ["#ABCDEF"] }] })).status).toBe(200);
    await fullRender(id, 2);
    for (const op of ops) {
      await rejectRoute(id, { expectRev: 1, ops: [op] }, 409, { rev: 2, opIndex: null });
      await rejectRoute(id, { expectRev: 2, ops: [op] }, 403, { opIndex: null }, RUN);
    }
    for (const bad of [{ ...ops[0], add: Array(17).fill("p-4") }, { op: "palette", colors: Array(13).fill("#111111") }, { op: "palette", recolor: Array(25).fill({ from: "#111111", to: "#222222" }) }, { op: "palette", colors: ["#12345678"] }, { op: "fonts", itemIds: ["a", "b", "c", "d"] }, { ...ops[3], extra: true }])
      await rejectRoute(id, { expectRev: 2, ops: [bad] }, 400, { opIndex: 0 });
    await rejectRoute(id, { expectRev: 2, ops: Array(51).fill(ops[0]) }, 400, { opIndex: null });
    await rejectRoute(id, { expectRev: 2, ops: Array(50).fill({ op: "insert", page: "index", position: { at: "end" }, html: "<p>" + "é".repeat(11000) + "</p>" }) }, 400, { opIndex: null });
    expect(SiteChangeRequestSchema.safeParse({ expectRev: 2, ops: [{ op: "class", page: "index", stashId: "s1" }] }).success).toBe(false);

    // 60-image cap
    const sixty = await built({ ...SPEC, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<section>" + Array.from({ length: 60 }, (_, i) => `<img src="stash:img_${i + 1}">`).join("") + '<img src="stash:img_1"></section>' }] }] });
    await rejectRoute(sixty, { expectRev: 1, ops: [img(sixty, "stash:img_61")] }, 422, { opIndex: null });
    expect((await post(sixty, { expectRev: 1, ops: [img(sixty, "stash:img_61", 59)] })).status).toBe(200);
    await fullRender(sixty, 2);
    expect(Object.keys(prov(sixty, 2).bindings.media)).toHaveLength(60);

    // Oversized class & recolor expansion
    const overCls = await built({ ...SPEC, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<section><h1>Heading</h1><p>${"x".repeat(39940)}</p></section>` }] }] });
    await rejectRoute(overCls, { expectRev: 1, ops: [cls(overCls, ["text-[1234567890123456789012345678901234567890123456789012345678px]"])] }, 422, { code: "invalid_spec", opIndex: null });
    const left = '<section><h1 class="bg-[#fff]">Heading</h1><p>', right = "</p></section>";
    const overRec = await built({ ...SPEC, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: left + "x".repeat(39998 - left.length - right.length) + right }] }] });
    await rejectRoute(overRec, { expectRev: 1, ops: [{ op: "palette", recolor: [{ from: "#FFFFFF", to: "#AABBCC" }] }] }, 422, { code: "invalid_spec", opIndex: null });

    // Media slot pinning, null/poster rejection, unauthorized fresh read
    const pin = await built({ ...SPEC, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: '<section><h1>Heading</h1><img src="stash:img_1"><img src="stash:img_2"><img src="stash:missing"><img src="stash:img_3" class="sc-stage__poster"></section>' }] }] });
    await rejectRoute(pin, { expectRev: 1, ops: [img(pin, "stash:missing")] }, 400, { code: "bad_value", opIndex: 0 });
    await rejectRoute(pin, { expectRev: 1, ops: [img(pin, "stash:img_2", 2)] }, 400, { code: "bad_value", opIndex: 0 });
    await rejectRoute(pin, { expectRev: 1, ops: [img(pin, "stash:img_4"), img(pin, "stash:img_5")] }, 422, { code: "collision", opIndex: 1 });
    await expect(changeSiteRev(scope, pin, { expectRev: 1, ops: [img(pin, "stash:img_4")] }, { ...noDefault, authorized: [] })).rejects.toMatchObject({ status: 403, extra: { code: "needs_authorization" } });
    expect((await post(pin, { expectRev: 1, ops: [img(pin, "stash:img_2")] })).status).toBe(200);
    expect(lib.mediaReads).toEqual([]);
    await fullRender(pin, 2);

    // Legacy fixtures: old-edit lifts, old-canvas & old-restore-no-spec refuse
    const legacy = (name: LegacyFixtureName) => {
      const mid = new MakeStore(store).ensure({ canvasId: "c_style", frameId: `f_style_${++n}`, makeType: "site", title: "Legacy" }).id;
      return { id: mid, rev: loadLegacyFixture(store, mid, siteDir(mid), name) };
    };
    const a = legacy("old-edit");
    const lifted = await changeSiteRev(scope, a.id, { expectRev: a.rev, ops: [cls(a.id, ["text-6xl"], ["text-5xl"], a.rev)] }, noDefault);
    expect(file(a.id, lifted.version.rev, "index.html")).toContain('class="text-6xl">Hello edited');
    await fullRender(a.id, lifted.version.rev);
    for (const name of ["old-canvas", "old-restore-no-spec"] as const) {
      const b = legacy(name);
      const old = await post(b.id, { expectRev: b.rev, ops: [{ op: "palette", colors: ["#ABCDEF"] }] });
      expect([old.status, old.body.code, existsSync(join(siteDir(b.id), `r${b.rev + 1}`))]).toEqual([409, "needs_rebuild", false]);
    }
  });
});
