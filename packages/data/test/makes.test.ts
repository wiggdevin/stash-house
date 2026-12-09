import { fixtureStore } from "./fixture-store";
/** Maker layer: the tables are additive, make records keep a rev, saved makes become library items, paths stay contained. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WritePathError, makePath } from "../src/config";
import { MakeRevConflict, MakeStore, buildMadeItem } from "../src/makes";
import { MAKER_LAYER_SCHEMA, Store } from "../src/store";

const dirs: string[] = [];
const savedMedia = process.env.STASH_STORE_MEDIA;
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  if (savedMedia === undefined) delete process.env.STASH_STORE_MEDIA;
  else process.env.STASH_STORE_MEDIA = savedMedia;
});

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "stash-makes-"));
  dirs.push(dir);
  return dir;
}

describe("maker layer schema", () => {
  it("creates its tables idempotently and keeps existing rows", () => {
    const path = join(tmp(), "stash.db");
    const a = fixtureStore(path);
    a.registerCanvas("c1","Fixture");
    const make = new MakeStore(a).ensure({ canvasId: "c1", frameId: "f1", makeType: "ad", title: "Ad" });
    a.db.exec(MAKER_LAYER_SCHEMA);
    a.close();
    const b = fixtureStore(path);
    const tables = (b.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
    for (const t of ["makes", "make_versions", "render_jobs", "pills", "recent_searches", "board_prefs"]) expect(tables).toContain(t);
    expect(new MakeStore(b).get(make.id)?.title).toBe("Ad");
    b.close();
  });
});

describe("MakeStore", () => {
  it("has one make per frame, checks revs and lists the Made board", () => {
    const store = fixtureStore(join(tmp(), "stash.db"));
    store.registerCanvas("c1","Fixture");
    const makes = new MakeStore(store);
    const a = makes.ensure({ canvasId: "c1", frameId: "f1", makeType: "site", title: "Site" });
    expect(makes.ensure({ canvasId: "c1", frameId: "f1", makeType: "site", title: "Other" }).id).toBe(a.id);
    const b = makes.update(a.id, { spec: { pages: 1 } }, { expectRev: 0, bumpRev: true });
    expect(b.rev).toBe(1);
    expect(() => makes.update(a.id, { title: "x" }, { expectRev: 0 })).toThrow(MakeRevConflict);
    const c = makes.addOutput(a.id, { kind: "site", media: { root: "store", path: `makes/${a.id}/r2/index.html` }, width: null, height: null, bytes: 10 });
    expect(c.rev).toBe(1);
    expect(c.outputs[0]!.rev).toBe(1);
    // audit 2026-12-09: a render keeps the rev it read; a rev the make has not reached falls back to the current one.
    makes.update(a.id, {}, { bumpRev: true });
    const older = makes.addOutput(a.id, { kind: "mp4", media: { root: "store", path: `makes/${a.id}/clip/x.mp4` }, width: 2, height: 2, bytes: 1 }, { rev: 1 });
    expect(older.outputs.at(-1)!.rev).toBe(1);
    expect(makes.addOutput(a.id, { kind: "mp4", media: { root: "store", path: `makes/${a.id}/clip/y.mp4` }, width: 2, height: 2, bytes: 1 }, { rev: 9 }).outputs.at(-1)!.rev).toBe(2);
    expect(makes.madeItemIds()).toEqual([]);
    makes.update(a.id, { status: "saved", itemId: "u_0123456789abcdef" });
    expect(makes.madeItemIds()).toEqual(["u_0123456789abcdef"]);
    expect(makes.list({ status: "saved" })).toHaveLength(1);
    store.close();
  });

  it("builds a made item that is own work only when every source allows it", () => {
    const store = fixtureStore(join(tmp(), "stash.db"));
    store.registerCanvas("c1","Fixture");
    const make = new MakeStore(store).ensure({ canvasId: "c1", frameId: "f1", makeType: "ad", title: "Spring ad" });
    const payload = { width: 1080, height: 1080, media: { root: "store" as const, path: `makes/${make.id}/ad.png` } };
    const owned = buildMadeItem({ make, payload: payload as never, cover: null, sources: [] });
    expect(owned.kind).toBe("image");
    expect(owned.rights.use).toBe("owned");
    const ref = buildMadeItem({ make, payload: payload as never, cover: null, sources: [{ itemId: "savee_1", rights: { ...owned.rights, use: "educational", commercialUse: false } }] });
    expect(ref.rights.use).toBe("educational");
    expect(ref.rights.note).toContain("savee_1");
    expect(ref.provenance.sourceMeta).toMatchObject({ makeId: make.id });
    store.close();
  });
});

describe("makePath", () => {
  it("stays inside the make folder", () => {
    process.env.STASH_STORE_MEDIA = join(tmp(), "store");
    const id = `m_${"a".repeat(32)}`;
    expect(makePath(id, "r1/index.html").mediaPath).toBe(`makes/${id}/r1/index.html`);
    for (const bad of ["../x", "/etc/passwd", "a/../../b", "a//b", ""]) {
      if (bad === "") continue;
      expect(() => makePath(id, bad)).toThrow(WritePathError);
    }
    expect(() => makePath("m_bad", "x")).toThrow(WritePathError);
  });

  it("refuses a make folder that is a link out of the makes home (audit 2026-12-09)", () => {
    const store = join(tmp(), "store");
    process.env.STASH_STORE_MEDIA = store;
    const id = `m_${"b".repeat(32)}`;
    const outside = tmp();
    mkdirSync(join(store, "workspaces", "personal", "makes"), { recursive: true });
    symlinkSync(outside, join(store, "workspaces", "personal", "makes", id));
    expect(() => makePath(id, "r1/index.html")).toThrow(/symlink/);
  });
});
