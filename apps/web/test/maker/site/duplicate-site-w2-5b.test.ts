// @vitest-environment node
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { SITE_BUILD_MAX_BYTES } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { tempStore } from "../../agent/server/helpers";
import { fixtureScope } from "../../fixture-store";
import { BASE, idOf, initLibrary, jsonInit, liveRun, routeCtx } from "./server-helpers";

const dir = tempStore("site-w2-5b");
initLibrary(dir);
const { getIdentityStore, getStore, listMakeVersions, MakeStore, makePath } = await import("@stash/data");
const { buildSiteRev, duplicateSiteRev, editSiteRev, readSiteRev, rebuildSectionRev, siteState } = await import("@/maker/site/service");
const { agentGlobals } = await import("@/agent-server/state");
const { siteReviews } = await import("@/maker/site/review");
const { routePolicies } = await import("@/lib/auth/route-policy");
const { remoteRouteDecisions: REMOTE_ROUTES } = await import("@/lib/auth/remote-routes");
const dupRoute = await import("@/app/api/makes/[makeId]/site/duplicate/route");
const { sitePlanFile, withMakeLock } = await import("@/maker/site/paths");
const { readStoredScrollRuntime } = await import("@stash/maker/site");

const src = join(dir, "src");
mkdirSync(src, { recursive: true });
writeFileSync(join(src, "img.jpg"), "fake-jpeg-bytes-v1");
writeFileSync(join(src, "img2.jpg"), "fake-jpeg-bytes-second-image");
const deps = (extra: Record<string, unknown> = {}) => ({
  resolveMedia: (ref: { itemId: string }) =>
    ref.itemId === "img_1" ? { file: join(src, "img.jpg"), bytes: 18 } : ref.itemId === "img_2" ? { file: join(src, "img2.jpg"), bytes: 29 } : null,
  resolveFonts: () => ({ fonts: [], warnings: [] }),
  defaultFontFile: null,
  ...extra,
}) as never;

const CANVAS = "c_w25b";
const sc = fixtureScope(CANVAS, "c_w25b_other");
const store = () => getStore(sc);
let n = 0;
const newMake = (canvasId = CANVAS) => new MakeStore(store()).ensure({ canvasId, frameId: `f_w25b_${++n}`, makeType: "site", title: "Studio" }).id;
const revDir = (id: string, rev = 1) => makePath(id, `site/r${rev}`).abs;
const revFile = (id: string, rev: number, file: string) => readFileSync(join(revDir(id, rev), file), "utf8");
const makeCount = () => (getIdentityStore().db.prepare("SELECT count(*) AS n FROM makes").get() as { n: number }).n;
const schema = () => getIdentityStore().db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const SPEC = {
  title: "Studio", lang: "en", mode: "static" as const, palette: ["#101010", "#fafafa"], fontItemIds: [] as string[],
  pages: [{
    path: "index", title: "Home", sections: [
      { key: "hero", name: "Hero", html: `<section class="p-8"><h1 class="text-5xl">Hello there</h1><p>Intro text</p><img src="stash:img_1" class="w-full" alt="Hero image"></section>` },
      { key: "work", name: "Work", html: `<h2 class="text-3xl">Work</h2><p>Work text</p>` },
    ],
  }],
};
const SPEC2 = { ...SPEC, pages: [{ ...SPEC.pages[0]!, sections: [{ key: "hero", name: "Hero", html: `<section><h1>Second</h1><img src="stash:img_2" alt="Second image"></section>` }] }] };
const OTHER_SPEC = { ...SPEC, pages: [{ ...SPEC.pages[0]!, sections: [{ key: "hero", name: "Hero", html: `<h1 class="text-4xl">A different site</h1>` }] }] };
const SCROLL_SPEC = { ...SPEC, mode: "scroll" as const, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<section class="p-8"><h1 data-sc-in class="text-5xl">Night drive</h1><img src="stash:img_1" alt="Hero image"></section>` }] }] };
const RUNTIME_BYTES = [...readStoredScrollRuntime().values()].reduce((s, b) => s + b.byteLength, 0);

function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(root, p)] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(root);
  return out;
}
const snapshot = (id: string) => ({ make: new MakeStore(store()).get(id), versions: listMakeVersions(store(), id, 200), files: tree(makePath(id, "").abs) });
const versionOf = (id: string) => listMakeVersions(store(), id, 1)[0]!.json as { bytes: number };
async function built(spec: unknown = SPEC, canvasId = CANVAS): Promise<string> {
  const id = newMake(canvasId);
  await buildSiteRev(sc, id, spec as never, { expectRev: 0, deps: deps({ authorized: ["img_1"] }) });
  return id;
}
const refusesCleanly = async (id: string, msg: RegExp, name = "") => {
  const c = makeCount();
  await expect(duplicateSiteRev(sc, id), name).rejects.toMatchObject({ status: 409, message: expect.stringMatching(msg) });
  expect(makeCount(), name).toBe(c);
};

describe("duplicateSiteRev core & isolation", () => {
  it("copies current rev cleanly without mutating source or DB schema, supports concurrent copies, and isolates edits/rebuilds", async () => {
    const before = schema();
    const id = await built();
    const orig = snapshot(id);
    const out = await duplicateSiteRev(sc, id);
    const copy = out.state.makeId;
    expect(copy).not.toBe(id);
    expect(out).toMatchObject({ sourceRev: 1, state: { canvasId: CANVAS, rev: 1, title: "Studio copy", frameId: expect.stringMatching(UUID) }, version: { rev: 1, kind: "build", fromRev: null } });
    expect(out.state.versions[0]).toMatchObject({ copiedFrom: { makeId: id, rev: 1 } });
    for (const f of ["index.html", "styles.css"]) expect(revFile(copy, 1, f)).toBe(revFile(id, 1, f));
    expect(new MakeStore(store()).get(copy)!.spec).toEqual(new MakeStore(store()).get(id)!.spec);

    // Mutate copy thoroughly: agent rebuild, build, edit, section rebuild
    await buildSiteRev(sc, copy, OTHER_SPEC as never, { expectRev: 1, deps: deps(), agent: true });
    await buildSiteRev(sc, copy, SPEC as never, { expectRev: 2, deps: deps({ authorized: ["img_1"] }) });
    await editSiteRev(sc, copy, { rev: 3, edits: [{ op: "text", page: "index", stashId: idOf(revFile(copy, 3, "index.html"), "p", "Intro text"), text: "Copy only" }] }, deps());
    await rebuildSectionRev(sc, copy, { rev: 4, key: "work", html: `<h2>Copy work</h2>` }, deps());
    expect(siteState(copy, store()).rev).toBe(5);
    expect(revFile(copy, 5, "index.html")).toContain("Copy only");

    // Concurrent duplicates succeed in turn
    const [a, b] = await Promise.all([duplicateSiteRev(sc, id), duplicateSiteRev(sc, id)]);
    expect(a.state.makeId).not.toBe(b.state.makeId);
    expect(a.state.frameId).not.toBe(b.state.frameId);
    expect(snapshot(id)).toEqual(orig);
    expect(schema()).toEqual(before);
  });

  it("copies edited source as kind edit (blocking agent full rebuild), and copies only current rev media", async () => {
    const id = await built();
    await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(revFile(id, 1, "index.html"), "p", "Intro text"), text: "Edited intro" }] }, deps());
    const orig = snapshot(id);
    const out = await duplicateSiteRev(sc, id);
    const copy = out.state.makeId;
    expect(out).toMatchObject({ sourceRev: 2, version: { rev: 1, kind: "edit" } });
    expect((await readSiteRev(copy, store(), { view: "read" })).makeId).toBe(copy);
    await editSiteRev(sc, copy, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(revFile(copy, 1, "index.html"), "p", "Edited intro"), text: "Copy intro" }] }, deps());
    await rebuildSectionRev(sc, copy, { rev: 2, key: "work", html: `<h2>Copy work</h2>` }, deps());
    await expect(buildSiteRev(sc, copy, OTHER_SPEC as never, { expectRev: 3, deps: deps(), agent: true })).rejects.toMatchObject({ status: 409, extra: { code: "history_incomplete" } });
    expect(snapshot(id)).toEqual(orig);

    const id2 = await built();
    await buildSiteRev(sc, id2, SPEC2 as never, { expectRev: 1, deps: deps({ authorized: ["img_2"] }) });
    const out2 = await duplicateSiteRev(sc, id2);
    const media = readdirSync(makePath(out2.state.makeId, "site/media").abs);
    expect(media).toHaveLength(1);
    expect(readFileSync(join(makePath(out2.state.makeId, "site/media").abs, media[0]!), "utf8")).toBe("fake-jpeg-bytes-second-image");
    const copiedBytes = ["index.html", "styles.css"].reduce((s, f) => s + statSync(join(revDir(out2.state.makeId), f)).size, 0) + statSync(join(makePath(out2.state.makeId, "site/media").abs, media[0]!)).size;
    expect(out2.version.bytes).toBe(copiedBytes);
  });

  it("enforces preflight refusals, scroll runtime accounting, and frameId collision retry", async () => {
    const draft = newMake();
    await refusesCleanly(draft, /no built version/);
    const okId = await built();
    await expect(duplicateSiteRev(sc, okId, { canvasId: "c_w25b_other" })).rejects.toMatchObject({ status: 403 });
    const ad = new MakeStore(store()).ensure({ canvasId: CANVAS, frameId: "f_w25b_ad", makeType: "ad", title: "Ad" }).id;
    await expect(duplicateSiteRev(sc, ad)).rejects.toMatchObject({ status: 400 });

    const gone = await built();
    rmSync(revDir(gone), { recursive: true, force: true });
    const c0 = makeCount();
    await expect(duplicateSiteRev(sc, gone)).rejects.toMatchObject({ status: 404 });
    expect(makeCount()).toBe(c0);

    const mediaFile = (id: string) => join(makePath(id, "site/media").abs, readdirSync(makePath(id, "site/media").abs)[0]!);
    const cases: [string, (id: string) => void, RegExp][] = [
      ["missing media", (id) => unlinkSync(mediaFile(id)), /media\/.+ is missing/],
      ["missing page", (id) => unlinkSync(join(revDir(id), "index.html")), /index\.html is missing/],
      ["linked asset", (id) => { const f = mediaFile(id); unlinkSync(f); symlinkSync(join(src, "img.jpg"), f); }, /media\/.+ is not a plain file/],
      ["over budget", (id) => truncateSync(mediaFile(id), SITE_BUILD_MAX_BYTES + 1), /larger than/],
      ["oversized page", (id) => truncateSync(join(revDir(id), "index.html"), 2 ** 30 + 1), /larger than/],
      ["oversized plan", (id) => { writeFileSync(sitePlanFile(id), "{}"); truncateSync(sitePlanFile(id), SITE_BUILD_MAX_BYTES + 1); }, /larger than/],
      ["linked prov", (id) => { const p = join(revDir(id), "provenance.json"); writeFileSync(join(dir, "prov-else.json"), readFileSync(p)); unlinkSync(p); symlinkSync(join(dir, "prov-else.json"), p); }, /provenance\.json is not a plain file/],
      ["too many pages", (id) => {
        const row = versionOf(id) as unknown as { pages: { path: string; title: string; file: string }[] };
        const pages = Array.from({ length: 7 }, (_, i) => ({ path: i ? `p${i}` : "index", title: `P${i}`, file: i ? `p${i}.html` : "index.html" }));
        for (const pg of pages.slice(1)) writeFileSync(join(revDir(id), pg.file), "<html><body>x</body></html>");
        getIdentityStore().db.prepare("UPDATE make_versions SET json = ? WHERE make_id = ? AND rev = 1").run(JSON.stringify({ ...row, pages }), id);
      }, /more than 6 pages/],
    ];
    for (const [name, damage, re] of cases) {
      const id = await built();
      damage(id);
      await refusesCleanly(id, re, name);
    }
    expect(lstatSync(join(src, "img.jpg")).isFile()).toBe(true);

    // Scroll runtime copy, missing runtime restoration, and runtime size accounting
    const scId = await built(SCROLL_SPEC);
    const scCopy = await duplicateSiteRev(sc, scId);
    expect(readdirSync(join(revDir(scCopy.state.makeId), "runtime")).sort()).toEqual(readdirSync(join(revDir(scId), "runtime")).sort());
    expect(scCopy.version.bytes).toBe(versionOf(scId).bytes);
    rmSync(join(revDir(scId), "runtime"), { recursive: true });
    expect((await duplicateSiteRev(sc, scId)).version.bytes).toBe(versionOf(scId).bytes);
    const scOver = await built(SCROLL_SPEC);
    const rest = ["index.html", "styles.css"].reduce((s, f) => s + statSync(join(revDir(scOver), f)).size, 0);
    truncateSync(mediaFile(scOver), SITE_BUILD_MAX_BYTES - rest - Math.floor(RUNTIME_BYTES / 2));
    await refusesCleanly(scOver, /larger than/);

    // Frame ID collision retry + exhaustion
    const taken = new MakeStore(store()).ensure({ canvasId: CANVAS, frameId: "f_w25b_taken", makeType: "site", title: "Draft" });
    const ids = ["f_w25b_taken", "f_w25b_fresh"];
    const picked = await duplicateSiteRev(sc, okId, { newFrameId: () => ids.shift()! });
    expect([picked.state.frameId, picked.state.makeId === taken.id]).toEqual(["f_w25b_fresh", false]);
    const c1 = makeCount();
    await expect(duplicateSiteRev(sc, okId, { newFrameId: () => "f_w25b_taken" })).rejects.toMatchObject({ status: 409 });
    expect(makeCount()).toBe(c1);
  });
});

describe("POST /api/makes/:makeId/site/duplicate", () => {
  it("registers policy, returns 201, rejects bad bodies/dead/other-canvas/closed runs", async () => {
    expect(routePolicies["/api/makes/[makeId]/site/duplicate"]).toEqual(routePolicies["/api/makes/[makeId]/site/build"]);
    expect(REMOTE_ROUTES["/api/makes/[makeId]/site/duplicate"]).toBe("POST");
    const id = await built();
    const res = await dupRoute.POST(new Request(`${BASE}/x`, jsonInit({})), routeCtx(id));
    expect(res.status).toBe(201);
    expect((await res.json()).state).toMatchObject({ frameId: expect.stringMatching(UUID), rev: 1 });

    const c = makeCount();
    for (const b of [{ frameId: "f_x" }, { canvasId: CANVAS }]) expect((await dupRoute.POST(new Request(`${BASE}/x`, jsonInit(b)), routeCtx(id))).status).toBe(400);
    const run = "r_" + "5".repeat(32);
    expect((await dupRoute.POST(new Request(`${BASE}/x`, jsonInit({}, { "x-stash-agent-run": run })), routeCtx(id))).status).toBe(403);
    agentGlobals().runs.set(run, liveRun(run, "canvas:c_w25b_other") as never);
    try { expect((await dupRoute.POST(new Request(`${BASE}/x`, jsonInit({}, { "x-stash-agent-run": run })), routeCtx(id))).status).toBe(403); }
    finally { agentGlobals().runs.delete(run); }
    expect(makeCount()).toBe(c);

    // The run that copied a site may review the copy, never the source
    const run3 = "r_" + "7".repeat(32), copier = liveRun(run3, `canvas:${CANVAS}`);
    agentGlobals().runs.set(run3, copier as never);
    try {
      const { state } = await (await dupRoute.POST(new Request(`${BASE}/api/makes/${id}/site/duplicate`, jsonInit({}, { "x-stash-agent-run": run3 })), routeCtx(id))).json();
      expect([...siteReviews(copier as never).frames]).toEqual([[state.frameId, { makeId: state.makeId, rev: 1 }]]);
      expect(state.makeId).not.toBe(id);
    } finally { agentGlobals().runs.delete(run3); }

    // Live run succeeds; closed while waiting for lock returns 403
    const run2 = "r_" + "6".repeat(32);
    const live = liveRun(run2, `canvas:${CANVAS}`) as ReturnType<typeof liveRun> & { closed?: boolean };
    agentGlobals().runs.set(run2, live as never);
    try {
      expect((await dupRoute.POST(new Request(`${BASE}/x`, jsonInit({}, { "x-stash-agent-run": run2 })), routeCtx(id))).status).toBe(201);
      const c2 = makeCount();
      let release!: () => void;
      const held = withMakeLock(id, () => new Promise<void>((r) => (release = r)));
      const queued = dupRoute.POST(new Request(`${BASE}/x`, jsonInit({}, { "x-stash-agent-run": run2 })), routeCtx(id));
      await new Promise((r) => setTimeout(r, 20));
      live.closed = true;
      release();
      await held;
      expect((await queued).status).toBe(403);
      expect(makeCount()).toBe(c2);
    } finally { agentGlobals().runs.delete(run2); }
  });
});
