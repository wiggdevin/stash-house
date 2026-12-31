import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { ClipTimelineSchema } from "@stash/schema";
import { afterEach, describe, expect, it } from "vitest";
import { WritePathError, makePath } from "../src/config";
import { MakeRevConflict, MakeStore, buildMadeItem } from "../src/makes";
import { addMakeVersion, commitMakeVersion, getMakeVersion, listMakeVersions } from "../src/make-versions";
import { activeRenderJob, createRenderJob, failRenderJob, finishRenderJob, getRenderJob, latestRenderJob, setRenderProgress } from "../src/render-jobs";
import type { Store } from "../src/store";
import { buildUserItem } from "../src/user-items";
import { WORKSPACE_SCHEMA } from "../src/workspace-schema";
import { fixtureMember, fixtureStore, hex32, tempDirs } from "./fixture-store";

const temps = tempDirs(), savedMedia = process.env.STASH_STORE_MEDIA;
afterEach(() => { temps.clean(); if (savedMedia === undefined) delete process.env.STASH_STORE_MEDIA; else process.env.STASH_STORE_MEDIA = savedMedia; });
function setupMake(makeType: "site" | "clip" | "ad" = "site", path = ":memory:") {
  const store = fixtureStore(path); store.registerCanvas("c1", "Fixture");
  return { store, make: new MakeStore(store).ensure({ canvasId: "c1", frameId: "f1", makeType, title: makeType }) };
}

describe("MakeStore, make versions & render jobs", () => {
  it("saves the drafts a clip or a site shows to the library with the make, and no other make's sources", () => {
    const pictures = (store: Store, ...titles: string[]) => titles.map((title, i) => {
      const item = buildUserItem({ kind: "image", title, payload: { media: { root: "store", path: `uploads/${title}.png` }, width: 64, height: 48 } } as never);
      return store.putItem({ ...item, provenance: { ...item.provenance, generation: { jobId: `g_${hex32(String(i))}`, mode: "generate", provider: "mock", model: "m", prompt: title, sourceItemIds: [], canvasId: null, draft: true } } } as never).id;
    });
    const from = (ids: string[]) => ids.map((itemId) => ({ itemId, part: null, role: "media" as const })), listed = (store: Store) => store.listItems().map((i) => i.title).sort();
    const { store, make } = setupMake("clip"), ids = pictures(store, "one", "two", "unused");
    const segments = [ids[0]!, "savee_1", ids[1]!].map((itemId, i) => ({ id: `s${i}`, itemId, part: null, inS: 0, durationS: 2, fit: "cover", transition: "cut" }));
    const timeline = ClipTimelineSchema.parse({ width: 1280, height: 720, fps: 30, background: "#000000", segments, overlays: [] });
    new MakeStore(store).update(make.id, { title: "Renamed" }); expect(listed(store)).toEqual([]);
    new MakeStore(store).update(make.id, { spec: { timeline } }); expect(listed(store)).toEqual(["one", "two"]);
    store.close();

    const { store: s2, make: site } = setupMake("site"), used = pictures(s2, "hero", "unused");
    commitMakeVersion(s2, { makeId: site.id, expectRev: 0, kind: "build", json: () => ({}), patch: { spec: {}, madeFrom: from([used[0]!]) } }); expect(listed(s2)).toEqual(["hero"]);
    s2.close();

    const { store: s3, make: ad } = setupMake("ad"); // its canvas holds what it shows, and the sync server saves that
    new MakeStore(s3).update(ad.id, { spec: {}, madeFrom: from(pictures(s3, "colours")) }); expect(listed(s3)).toEqual([]);
    s3.close();
  });

  it("applies maker schema idempotently, manages revs/outputs/Made board, builds made items, and contains makePath", () => {
    const path = join(temps.make("stash-makes-"), "stash.db"), { store: a, make } = setupMake("ad", path);
    a.db.exec(WORKSPACE_SCHEMA); a.close();
    const b = fixtureStore(path), tables = (b.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
    for (const t of ["makes", "make_versions", "render_jobs", "pills", "recent_searches", "board_prefs"]) expect(tables).toContain(t);
    expect(new MakeStore(b).get(make.id)?.title).toBe("ad"); b.close();

    const { store, make: m } = setupMake("site"), makes = new MakeStore(store);
    expect([makes.ensure({ canvasId: "c1", frameId: "f1", makeType: "site", title: "Other" }).id, makes.update(m.id, { spec: { pages: 1 } }, { expectRev: 0, bumpRev: true }).rev]).toEqual([m.id, 1]);
    expect(() => makes.update(m.id, { title: "x" }, { expectRev: 0 })).toThrow(MakeRevConflict);
    const out1 = makes.addOutput(m.id, { kind: "site", media: { root: "store", path: `makes/${m.id}/r2/index.html` }, width: null, height: null, bytes: 10 });
    makes.update(m.id, {}, { bumpRev: true });
    expect([out1.rev, out1.outputs[0]!.rev, makes.addOutput(m.id, { kind: "mp4", media: { root: "store", path: `makes/${m.id}/clip/x.mp4` }, width: 2, height: 2, bytes: 1 }, { rev: 1 }).outputs.at(-1)!.rev, makes.addOutput(m.id, { kind: "mp4", media: { root: "store", path: `makes/${m.id}/clip/y.mp4` }, width: 2, height: 2, bytes: 1 }, { rev: 9 }).outputs.at(-1)!.rev, makes.madeItemIds()])
      .toEqual([1, 1, 1, 2, []]);
    makes.update(m.id, { status: "saved", itemId: "u_0123456789abcdef" });
    expect([makes.madeItemIds(), makes.list({ status: "saved" }).length]).toEqual([["u_0123456789abcdef"], 1]); store.close();

    const { store: s2, make: ad } = setupMake("ad"), payload = { width: 1080, height: 1080, media: { root: "store" as const, path: `makes/${ad.id}/ad.png` } };
    const owned = buildMadeItem({ make: ad, payload: payload as never, cover: null, sources: [] });
    const ref = buildMadeItem({ make: ad, payload: payload as never, cover: null, sources: [{ itemId: "savee_1", rights: { ...owned.rights, use: "educational", commercialUse: false } }] });
    expect([owned.kind, owned.rights.use, ref.rights.use, ref.rights.note.includes("savee_1")]).toEqual(["image", "owned", "educational", true]);
    expect(ref.provenance.sourceMeta).toMatchObject({ makeId: ad.id }); s2.close();

    const storeDir = join(temps.make("stash-makes-"), "store"), id = `m_${hex32("a")}`, linkId = `m_${hex32("b")}`, outside = temps.make("stash-outside-");
    process.env.STASH_STORE_MEDIA = storeDir;
    expect(makePath(id, "r1/index.html").mediaPath).toBe(`makes/${id}/r1/index.html`);
    for (const bad of ["../x", "/etc/passwd", "a/../../b", "a//b"]) expect(() => makePath(id, bad)).toThrow(WritePathError);
    expect(() => makePath("m_bad", "x")).toThrow(WritePathError);
    mkdirSync(join(storeDir, "workspaces", "personal", "makes"), { recursive: true });
    symlinkSync(outside, join(storeDir, "workspaces", "personal", "makes", linkId));
    expect(() => makePath(linkId, "r1/index.html")).toThrow(/symlink/);
  });

  it("lists the look of the sites this user built last, newest first", () => {
    const store = fixtureStore(":memory:"), makes = new MakeStore(store);
    store.registerCanvas("c1", "Fixture");
    const add = (frameId: string, makeType: "site" | "ad", spec: Record<string, unknown> | null, built = true, by = makes) => {
      const { id } = by.ensure({ canvasId: "c1", frameId, makeType, title: frameId });
      by.update(id, { spec }, { bumpRev: built });
      store.prepare("UPDATE makes SET created_at=? WHERE workspace_id=:workspace AND id=?").run(`2026-01-0${frameId.slice(1)}T00:00:00.000Z`, id);
    };
    add("f1", "site", { palette: ["#112233"], fontItemIds: ["font_a"], pages: [{ html: '<img src="stash:u_a.b:1#cover"><img src="stash:u_c"><img src="stash:u_c">' }] });
    add("f2", "site", { pages: [] });
    add("f3", "ad", { palette: ["#445566"] });
    add("f4", "site", { palette: ["#445566"] }, false);
    add("f5", "site", { palette: ["#778899"] });
    add("f6", "site", { palette: ["#AABBCC"] }, true, new MakeStore(fixtureMember(store, "user_other")));
    const look = (title: string, palette: string[] = [], fontItemIds: string[] = [], pictures: string[] = []) => ({ title, palette, fontItemIds, pictures });
    expect(makes.recentSites(9)).toEqual([look("f5", ["#778899"]), look("f2"), look("f1", ["#112233"], ["font_a"], ["u_a.b:1", "u_c"])]);
    expect(makes.recentSites(1)).toEqual([look("f5", ["#778899"])]);
  });

  it("commits make versions atomically and tracks render job lifecycle", () => {
    const { store, make } = setupMake("site", join(temps.make("stash-versions-"), "stash.db"));
    const a = commitMakeVersion(store, { makeId: make.id, expectRev: 0, kind: "build", json: (rev) => ({ rev, note: "Built" }), patch: { spec: { title: "x" }, madeFrom: [{ itemId: "i1", part: null, role: "media" }] } });
    commitMakeVersion(store, { makeId: make.id, expectRev: 1, kind: "edit", json: (rev) => ({ rev }) });
    expect([a.rev, a.madeFrom.length, a.spec, listMakeVersions(store, make.id).map((v) => [v.rev, v.kind]), getMakeVersion(store, make.id, 1)?.json])
      .toEqual([1, 1, { title: "x" }, [[2, "edit"], [1, "build"]], { rev: 1, note: "Built" }]);
    expect(() => commitMakeVersion(store, { makeId: make.id, expectRev: 0, kind: "edit", json: () => ({}) })).toThrow(MakeRevConflict);
    expect(listMakeVersions(store, make.id)).toHaveLength(2); store.close();

    const { store: s2, make: m2 } = setupMake("site"); addMakeVersion(s2, m2.id, 1, "build", {});
    expect(() => commitMakeVersion(s2, { makeId: m2.id, expectRev: 0, kind: "build", json: () => ({}) })).toThrow();
    expect(new MakeStore(s2).get(m2.id)?.rev).toBe(0); s2.close();

    const { store: s3, make: clip } = setupMake("clip"), job = createRenderJob(s3, clip.id);
    expect(job).toMatchObject({ makeId: clip.id, status: "queued", progress: 0, error: null });
    expect([/^r_[0-9a-f]{32}$/.test(job.id), activeRenderJob(s3)?.id]).toEqual([true, job.id]);
    setRenderProgress(s3, job.id, 0.6); setRenderProgress(s3, job.id, 0.4);
    expect(getRenderJob(s3, job.id)).toMatchObject({ status: "running", progress: 0.6 });
    expect(finishRenderJob(s3, job.id)).toMatchObject({ status: "done", progress: 1 });
    setRenderProgress(s3, job.id, 0.1); failRenderJob(s3, job.id, "late");
    expect(getRenderJob(s3, job.id)).toMatchObject({ status: "done", progress: 1, error: null });
    expect(activeRenderJob(s3)).toBeNull();

    const r1 = createRenderJob(s3, clip.id); failRenderJob(s3, r1.id, `line one\n  line two ${"x".repeat(900)}`);
    const failed = getRenderJob(s3, r1.id)!, r2 = createRenderJob(s3, clip.id);
    expect([failed.status, failed.error!.startsWith("line one line two"), failed.error!.length, latestRenderJob(s3, clip.id)?.id, latestRenderJob(s3, "m_missing"), getRenderJob(s3, "r_nope")])
      .toEqual(["failed", true, 500, r2.id, null, null]);
    s3.db.prepare("DELETE FROM makes WHERE id=?").run(clip.id);
    expect(getRenderJob(s3, r1.id)).toBeNull(); s3.close();
  });
});
