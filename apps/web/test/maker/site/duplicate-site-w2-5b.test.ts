// @vitest-environment node
/**
 * W2-5b duplicate a built site, web side: duplicateSiteRev copies the source make's current rev into a new make (other
 * id, own rev 1 row, own files and media) on the same canvas; editing or rebuilding the copy leaves the source's make
 * row, version rows and files byte-for-byte as they were; refusals; the route's run fence; the database schema is the
 * same before and after (no table, column or index added).
 */
import { fixtureScope } from "../../fixture-store";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { SITE_BUILD_MAX_BYTES } from "@stash/schema";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { tempStore } from "../../agent/server/helpers";

const dir = tempStore("site-w2-5b");
mkdirSync(join(dir, "library"));
writeFileSync(join(dir, "library", "library.json"), JSON.stringify({ version: 1, generated: "2026-12-11", boards: [], items: [] }));
process.env.STASH_DATA_HOME = join(dir, "library");
const { getIdentityStore, getStore, listMakeVersions, MakeStore, makePath } = await import("@stash/data");
const { buildSiteRev, duplicateSiteRev, editSiteRev, readSiteRev, rebuildSectionRev, siteState } = await import("@/maker/site/service");
const { agentGlobals } = await import("@/agent-server/state");
const { routePolicies } = await import("@/lib/auth/route-policy");
const { remoteRouteDecisions: REMOTE_ROUTES } = await import("@/lib/auth/remote-routes");
const dupRoute = await import("@/app/api/makes/[makeId]/site/duplicate/route");
const { sitePlanFile, withMakeLock } = await import("@/maker/site/paths");
const { readStoredScrollRuntime } = await import("@stash/maker/site");

const BASE = "http://127.0.0.1:5346";
const H = { host: "127.0.0.1:5346" };
const json = (b: unknown, extra: Record<string, string> = {}) => ({ method: "POST", headers: { ...H, "content-type": "application/json", ...extra }, body: JSON.stringify(b) });
const ctx = (makeId: string) => ({ params: Promise.resolve({ makeId }) });

const src = join(dir, "src");
mkdirSync(src, { recursive: true });
writeFileSync(join(src, "img.jpg"), "fake-jpeg-bytes-v1");
writeFileSync(join(src, "img2.jpg"), "fake-jpeg-bytes-second-image");
const deps = (extra: Record<string, unknown> = {}) =>
  ({
    resolveMedia: (ref: { itemId: string }) => (ref.itemId === "img_1" ? { file: join(src, "img.jpg"), bytes: 18 } : ref.itemId === "img_2" ? { file: join(src, "img2.jpg"), bytes: 29 } : null),
    resolveFonts: () => ({ fonts: [], warnings: [] }),
    defaultFontFile: null,
    ...extra,
  }) as never;

const CANVAS = "c_w25b";
const sc = fixtureScope(CANVAS, "c_w25b_other");
const store = () => getStore(sc);
let n = 0;
const newMake = (canvasId = CANVAS) => new MakeStore(store()).ensure({ canvasId, frameId: `f_w25b_${++n}`, makeType: "site", title: "Studio" }).id;
const revFile = (id: string, rev: number, file: string) => readFileSync(join(makePath(id, `site/r${rev}`).abs, file), "utf8");

const SPEC = {
  title: "Studio",
  lang: "en",
  mode: "static" as const,
  palette: ["#101010", "#fafafa"],
  fontItemIds: [] as string[],
  pages: [
    {
      path: "index",
      title: "Home",
      sections: [
        { key: "hero", name: "Hero", html: `<section class="p-8"><h1 class="text-5xl">Hello there</h1><p>Intro text</p><img src="stash:img_1" class="w-full" alt="Hero image"></section>` },
        { key: "work", name: "Work", html: `<h2 class="text-3xl">Work</h2><p>Work text</p>` },
      ],
    },
  ],
};
const SPEC2 = { ...SPEC, pages: [{ ...SPEC.pages[0]!, sections: [{ key: "hero", name: "Hero", html: `<section><h1>Second</h1><img src="stash:img_2" alt="Second image"></section>` }] }] };
const OTHER_SPEC = { ...SPEC, pages: [{ ...SPEC.pages[0]!, sections: [{ key: "hero", name: "Hero", html: `<h1 class="text-4xl">A different site</h1>` }] }] };

function idOf(html: string, tag: string, text: string): string {
  const m = new RegExp(`<${tag} data-stash-id="(s[0-9a-z]+)"[^>]*>${text}</${tag}>`).exec(html);
  if (!m) throw new Error(`no <${tag}> "${text}"`);
  return m[1]!;
}

/** Every file under a make's folder by relative path, with its sha256. */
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
/** The make row, its version rows and its files: what "the original is unchanged" compares. */
const snapshot = (id: string) => ({ make: new MakeStore(store()).get(id), versions: listMakeVersions(store(), id, 200), files: tree(makePath(id, "").abs) });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const makeCount = () => (getIdentityStore().db.prepare("SELECT count(*) AS n FROM makes").get() as { n: number }).n;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const liveRunOf = (runId: string, scope: string): any => ({ runId, scope, agentName: "a", conversationId: "c", storeScope: fixtureScope(), allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), push: () => undefined });
const schema = () => getIdentityStore().db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();

async function built(spec: unknown = SPEC, canvasId = CANVAS): Promise<string> {
  const id = newMake(canvasId);
  await buildSiteRev(sc, id, spec as never, { expectRev: 0, deps: deps({ authorized: ["img_1"] }) });
  return id;
}

describe("W2-5b duplicateSiteRev", () => {
  it("copies the current rev into a new make: other make id, own rev 1 row, equal pages and css, own media file", async () => {
    const before = schema();
    expect((before as { name: string }[]).map((r) => r.name)).toEqual(expect.arrayContaining(["makes", "make_versions"]));
    const id = await built();
    const orig = snapshot(id);
    const out = await duplicateSiteRev(sc, id);
    const copy = out.state.makeId;
    expect(copy).not.toBe(id);
    expect(out.state.versions[0]).toMatchObject({ copiedFrom: { makeId:id, rev:1 } });
    expect(out.state.frameId).toMatch(UUID);
    expect(out).toMatchObject({ sourceRev: 1, state: { canvasId: CANVAS, rev: 1, title: "Studio copy" }, version: { rev: 1, kind: "build", fromRev: null } });
    const row = listMakeVersions(store(), copy, 200);
    expect(row).toHaveLength(1);
    for (const f of ["index.html", "styles.css"]) expect(revFile(copy, 1, f)).toBe(revFile(id, 1, f));
    expect(out.version.pages).toEqual(siteState(id, store()).versions[0]!.pages);
    expect(new MakeStore(store()).get(copy)!.spec).toEqual(new MakeStore(store()).get(id)!.spec);
    const media = readdirSync(makePath(id, "site/media").abs);
    expect(media.length).toBeGreaterThan(0);
    for (const f of media) expect(readFileSync(join(makePath(copy, "site/media").abs, f))).toEqual(readFileSync(join(makePath(id, "site/media").abs, f)));
    expect(snapshot(id)).toEqual(orig);
    expect(schema()).toEqual(before);
  });

  it("editing, section-rebuilding and fully rebuilding the copy leaves the original's make, version rows and files unchanged", async () => {
    const before = schema();
    const id = await built();
    const orig = snapshot(id);
    const copy = (await duplicateSiteRev(sc, id)).state.makeId;
    // An agent full rebuild from a different description: the copy of a clean build has no targeted changes.
    await buildSiteRev(sc, copy, OTHER_SPEC as never, { expectRev: 1, deps: deps(), agent: true });
    await buildSiteRev(sc, copy, SPEC as never, { expectRev: 2, deps: deps({ authorized: ["img_1"] }) });
    const v3 = revFile(copy, 3, "index.html");
    await editSiteRev(sc, copy, { rev: 3, edits: [{ op: "text", page: "index", stashId: idOf(v3, "p", "Intro text"), text: "Copy only" }] }, deps());
    await rebuildSectionRev(sc, copy, { rev: 4, key: "work", html: `<h2>Copy work</h2>` }, deps());
    expect(siteState(copy, store()).rev).toBe(5);
    expect(revFile(copy, 5, "index.html")).toContain("Copy only");
    expect(snapshot(id)).toEqual(orig);
    expect(revFile(id, 1, "index.html")).not.toContain("Copy only");
    expect(schema()).toEqual(before);
  });

  it("a source with targeted changes copies as an edit: reads, edits and section rebuilds work; an agent full rebuild of another description is refused (history incomplete)", async () => {
    const id = await built();
    const v1 = revFile(id, 1, "index.html");
    await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(v1, "p", "Intro text"), text: "Edited intro" }] }, deps());
    const orig = snapshot(id);
    const out = await duplicateSiteRev(sc, id);
    const copy = out.state.makeId;
    expect(out).toMatchObject({ sourceRev: 2, version: { rev: 1, kind: "edit" } });
    expect(revFile(copy, 1, "index.html")).toBe(revFile(id, 2, "index.html"));
    const read = await readSiteRev(copy, store(), { view: "read" });
    expect(read.makeId).toBe(copy);
    expect(read.rev).toBe(1);
    await editSiteRev(sc, copy, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(revFile(copy, 1, "index.html"), "p", "Edited intro"), text: "Copy intro" }] }, deps());
    await rebuildSectionRev(sc, copy, { rev: 2, key: "work", html: `<h2>Copy work</h2>` }, deps());
    await expect(buildSiteRev(sc, copy, OTHER_SPEC as never, { expectRev: 3, deps: deps(), agent: true })).rejects.toMatchObject({ status: 409, extra: { code: "history_incomplete" } });
    expect(snapshot(id)).toEqual(orig);
  });

  it("refuses: a site with no built version, another canvas, a non-site make; none leaves a make behind", async () => {
    const draft = newMake();
    const n0 = makeCount();
    await expect(duplicateSiteRev(sc, draft)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/no built version/) });
    const id = await built();
    const n1 = makeCount();
    await expect(duplicateSiteRev(sc, id, { canvasId: "c_w25b_other" })).rejects.toMatchObject({ status: 403 });
    const ad = new MakeStore(store()).ensure({ canvasId: CANVAS, frameId: "f_w25b_ad", makeType: "ad", title: "Ad" }).id;
    await expect(duplicateSiteRev(sc, ad)).rejects.toMatchObject({ status: 400 });
    expect(n1).toBe(n0 + 1);
    expect(makeCount()).toBe(n1 + 1); // the ad make only
  });

  it("a source whose rev folder is gone refuses and leaves no make", async () => {
    const id = await built();
    rmSync(makePath(id, "site/r1").abs, { recursive: true, force: true });
    const n = makeCount();
    await expect(duplicateSiteRev(sc, id)).rejects.toMatchObject({ status: 404 });
    expect(makeCount()).toBe(n);
  });

  // Fix batch 1, BLOCK 1 + WARN 1: only what the current rev needs, checked before any make is made.
  it("copies only the media the current rev references, not an older rev's; the version bytes are what was copied", async () => {
    const id = await built();
    await buildSiteRev(sc, id, SPEC2 as never, { expectRev: 1, deps: deps({ authorized: ["img_2"] }) });
    expect(readdirSync(makePath(id, "site/media").abs)).toHaveLength(2);
    const orig = snapshot(id);
    const out = await duplicateSiteRev(sc, id);
    const copy = out.state.makeId;
    const media = readdirSync(makePath(copy, "site/media").abs);
    expect(media).toHaveLength(1);
    expect(readFileSync(join(makePath(copy, "site/media").abs, media[0]!), "utf8")).toBe("fake-jpeg-bytes-second-image");
    expect(revFile(copy, 1, "index.html")).toContain(`media/${media[0]}`);
    const copied = ["index.html", "styles.css"].reduce((n, f) => n + statSync(join(makePath(copy, "site/r1").abs, f)).size, 0) + statSync(join(makePath(copy, "site/media").abs, media[0]!)).size;
    expect(out.version.bytes).toBe(copied);
    expect(snapshot(id)).toEqual(orig);
  });

  it("refuses, leaving no make, when a required media file is missing, a recorded page is missing, an asset is a link, or the copy is over the build size", async () => {
    const mediaFile = (id: string) => join(makePath(id, "site/media").abs, readdirSync(makePath(id, "site/media").abs)[0]!);
    const cases: [string, (id: string) => void, RegExp][] = [
      ["missing media", (id) => unlinkSync(mediaFile(id)), /media\/.+ is missing/],
      ["missing page", (id) => unlinkSync(join(makePath(id, "site/r1").abs, "index.html")), /index\.html is missing/],
      ["linked asset", (id) => { const f = mediaFile(id); unlinkSync(f); symlinkSync(join(src, "img.jpg"), f); }, /media\/.+ is not a plain file/],
      ["over budget", (id) => truncateSync(mediaFile(id), SITE_BUILD_MAX_BYTES + 1), /larger than/],
    ];
    for (const [name, damage, msg] of cases) {
      const id = await built();
      damage(id);
      const n = makeCount();
      await expect(duplicateSiteRev(sc, id), name).rejects.toMatchObject({ status: 409, message: expect.stringMatching(msg) });
      expect(makeCount(), name).toBe(n);
    }
    expect(lstatSync(join(src, "img.jpg")).isFile()).toBe(true);
  });

  it("two duplicates at once both succeed in turn with their own make and frame; the source is unchanged", async () => {
    const id = await built();
    const orig = snapshot(id);
    const [a, b] = await Promise.all([duplicateSiteRev(sc, id), duplicateSiteRev(sc, id)]);
    expect(a.state.makeId).not.toBe(b.state.makeId);
    expect(a.state.frameId).not.toBe(b.state.frameId);
    for (const o of [a, b]) expect(o.state.rev).toBe(1);
    expect(snapshot(id)).toEqual(orig);
  });
});

const SCROLL_SPEC = { ...SPEC, mode: "scroll" as const, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<section class="p-8"><h1 data-sc-in class="text-5xl">Night drive</h1><img src="stash:img_1" alt="Hero image"></section>` }] }] };
const RUNTIME_BYTES = [...readStoredScrollRuntime().values()].reduce((n, b) => n + b.byteLength, 0);
const rev1 = (id: string) => makePath(id, "site/r1").abs;
const versionOf = (id: string) => listMakeVersions(store(), id, 1)[0]!.json as { bytes: number };
const refusesCleanly = async (id: string, msg: RegExp, name = "") => {
  const n = makeCount();
  await expect(duplicateSiteRev(sc, id), name).rejects.toMatchObject({ status: 409, message: expect.stringMatching(msg) });
  expect(makeCount(), name).toBe(n);
};

describe("W2-5b duplicateSiteRev, fix batch 2: one complete preflight", () => {
  it("a scroll copy writes the pinned runtime and its bytes equal the source build's accounting", async () => {
    const id = await built(SCROLL_SPEC);
    const out = await duplicateSiteRev(sc, id);
    const copy = out.state.makeId;
    expect(readdirSync(join(rev1(copy), "runtime")).sort()).toEqual(readdirSync(join(rev1(id), "runtime")).sort());
    expect(out.version.bytes).toBe(versionOf(id).bytes);
  });

  it("a scroll copy that fits only without its runtime is refused as too large", async () => {
    const id = await built(SCROLL_SPEC);
    const media = join(makePath(id, "site/media").abs, readdirSync(makePath(id, "site/media").abs)[0]!);
    const rest = ["index.html", "styles.css"].reduce((n, f) => n + statSync(join(rev1(id), f)).size, 0);
    truncateSync(media, SITE_BUILD_MAX_BYTES - rest - Math.floor(RUNTIME_BYTES / 2));
    await refusesCleanly(id, /larger than/);
  });

  it("scroll pages whose runtime folder is gone still copy completely: the runtime is written from the pinned copy", async () => {
    const id = await built(SCROLL_SPEC);
    rmSync(join(rev1(id), "runtime"), { recursive: true });
    const out = await duplicateSiteRev(sc, id);
    expect(readdirSync(join(rev1(out.state.makeId), "runtime")).length).toBeGreaterThan(0);
    expect(out.version.bytes).toBe(versionOf(id).bytes);
  });

  it("an oversized page file is refused by its size, without being read", async () => {
    const id = await built();
    truncateSync(join(rev1(id), "index.html"), 2 ** 30 + 1); // sparse; reading it as text would throw, not refuse
    await refusesCleanly(id, /larger than/);
  });

  it("an oversized plan file is refused", async () => {
    const id = await built();
    writeFileSync(sitePlanFile(id), "{}");
    truncateSync(sitePlanFile(id), SITE_BUILD_MAX_BYTES + 1);
    await refusesCleanly(id, /larger than/);
  });

  it("a linked provenance file is refused", async () => {
    const id = await built();
    const prov = join(rev1(id), "provenance.json");
    writeFileSync(join(dir, "prov-elsewhere.json"), readFileSync(prov));
    unlinkSync(prov);
    symlinkSync(join(dir, "prov-elsewhere.json"), prov);
    await refusesCleanly(id, /provenance\.json is not a plain file/);
  });

  it("a version with more pages than a build allows is refused", async () => {
    const id = await built();
    const row = versionOf(id) as unknown as { pages: { path: string; title: string; file: string }[] };
    const pages = Array.from({ length: 7 }, (_, i) => ({ path: i ? `p${i}` : "index", title: `P${i}`, file: i ? `p${i}.html` : "index.html" }));
    for (const pg of pages.slice(1)) writeFileSync(join(rev1(id), pg.file), "<html><body>x</body></html>");
    getIdentityStore().db.prepare("UPDATE make_versions SET json = ? WHERE make_id = ? AND rev = 1").run(JSON.stringify({ ...row, pages }), id);
    await refusesCleanly(id, /more than 6 pages/);
  });

  it("a minted frame id that already has a make is never used: the next id is tried, the existing draft is untouched; all taken refuses", async () => {
    const id = await built();
    const draft = new MakeStore(store()).ensure({ canvasId: CANVAS, frameId: "f_w25b_taken", makeType: "site", title: "Draft" });
    const rowOf = () => ({ make: new MakeStore(store()).get(draft.id), versions: listMakeVersions(store(), draft.id, 200), folder: existsSync(makePath(draft.id, "").abs) });
    const before = rowOf();
    const ids = ["f_w25b_taken", "f_w25b_fresh"];
    const out = await duplicateSiteRev(sc, id, { newFrameId: () => ids.shift()! });
    expect(out.state.frameId).toBe("f_w25b_fresh");
    expect(out.state.makeId).not.toBe(draft.id);
    expect(rowOf()).toEqual(before);
    const n = makeCount();
    await expect(duplicateSiteRev(sc, id, { newFrameId: () => "f_w25b_taken" })).rejects.toMatchObject({ status: 409 });
    expect(makeCount()).toBe(n);
    expect(rowOf()).toEqual(before);
  });
});

describe("W2-5b POST /api/makes/:makeId/site/duplicate", () => {
  it("is registered like the other site write routes", () => {
    expect(routePolicies["/api/makes/[makeId]/site/duplicate"]).toEqual(routePolicies["/api/makes/[makeId]/site/build"]);
    expect(REMOTE_ROUTES["/api/makes/[makeId]/site/duplicate"]).toBe("POST");
  });

  it("answers 201 with the new make and the frame id the server picked; a body frame id, an agent run of another canvas or a dead run is refused and copies nothing", async () => {
    const id = await built();
    const res = await dupRoute.POST(new Request(`${BASE}/x`, json({})), ctx(id));
    expect(res.status).toBe(201);
    expect((await res.json()).state).toMatchObject({ frameId: expect.stringMatching(UUID), rev: 1 });
    const n = makeCount();
    for (const body of [{ frameId: "f_w25b_route_x" }, { canvasId: CANVAS }]) expect((await dupRoute.POST(new Request(`${BASE}/x`, json(body)), ctx(id))).status).toBe(400);

    const run = "r_" + "5".repeat(32);
    const dead = await dupRoute.POST(new Request(`${BASE}/x`, json({}, { "x-stash-agent-run": run })), ctx(id));
    expect(dead.status).toBe(403);
    agentGlobals().runs.set(run, liveRunOf(run, "canvas:c_w25b_other"));
    try {
      const other = await dupRoute.POST(new Request(`${BASE}/x`, json({}, { "x-stash-agent-run": run })), ctx(id));
      expect(other.status).toBe(403);
    } finally {
      agentGlobals().runs.delete(run);
    }
    expect(makeCount()).toBe(n);
    expect(existsSync(makePath(id, "site/r1").abs)).toBe(true);
  });

  it("a live run on this canvas copies (201); a run closed while its copy waits for the source lock copies nothing (403)", async () => {
    const id = await built();
    const run = "r_" + "6".repeat(32);
    const live = liveRunOf(run, `canvas:${CANVAS}`);
    agentGlobals().runs.set(run, live);
    try {
      const ok = await dupRoute.POST(new Request(`${BASE}/x`, json({}, { "x-stash-agent-run": run })), ctx(id));
      expect(ok.status).toBe(201);
      const n = makeCount();
      let release!: () => void;
      const held = withMakeLock(id, () => new Promise<void>((r) => (release = r)));
      const queued = dupRoute.POST(new Request(`${BASE}/x`, json({}, { "x-stash-agent-run": run })), ctx(id));
      await new Promise((r) => setTimeout(r, 20));
      live.closed = true;
      release();
      await held;
      expect((await queued).status).toBe(403);
      expect(makeCount()).toBe(n);
    } finally {
      agentGlobals().runs.delete(run);
    }
  });
});
