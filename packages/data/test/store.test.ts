import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIXTURES } from "@stash/schema/fixtures";
import * as data from "../src/index";
import { IDENTITY_SCHEMA } from "../src/auth-schema";
import { MoveSaveError, Store } from "../src/store";
import { TABLES_PHASE_VERSION, WORKSPACE_SCHEMA } from "../src/workspace-schema";
import { PNG, fixtureScope, fixtureStore, hex32, tempDirs } from "./fixture-store";

const temps = tempDirs(), mode = process.env.STASH_AUTH_MODE;
const tempStore = () => fixtureStore(join(temps.make("stash-store-"), "stash.db"));
afterEach(() => { vi.unstubAllEnvs(); if (mode === undefined) delete process.env.STASH_AUTH_MODE; else process.env.STASH_AUTH_MODE = mode; temps.clean(); });

describe("Store CRUD, config, media phase & upload sweep", () => {
  it("handles boards, ordered saves, savedBoardsOf, items, memberships, moveSave repair, and cover cleanup", () => {
    const s = tempStore(), b = s.createBoard({ title: "Type tests" });
    s.addSaves(b.id, ["a", "b"]); s.addSaves(b.id, ["b", "c"]);
    const saves = s.listSaves(b.id);
    expect([b.origin, saves.map((x) => x.itemId), s.getBoard(b.id)!.itemCount]).toEqual(["user", ["a", "b", "c"], 3]);
    expect(() => s.addSaves("motion", ["a"])).toThrow(/unknown user board/);

    const b2 = s.createBoard({ title: "B" }); s.addSaves(b2.id, ["a"]); s.addSaves(b2.id, ["z"], "cover");
    expect([s.savedBoardsOf(["a", "b", "z", "nope", "a"]), s.savedBoardsOf([])]).toEqual([[{ itemId: "a", boardIds: [b.id, b2.id].sort() }, { itemId: "b", boardIds: [b.id] }], []]);
    expect(() => s.savedBoardsOf(Array.from({ length: 101 }, (_, i) => `i${i}`))).toThrow(/at most 100/);

    const [sa, sb, sc] = saves;
    expect(() => s.moveSave(sa!.id, null, null)).toThrow(MoveSaveError);
    s.moveSave(sa!.id, sb!.id, null);
    expect(s.listSaves(b.id).map((x) => x.itemId)).toEqual(["b", "a", "c"]);
    expect(() => s.moveSave(sc!.id, sa!.id, sb!.id)).toThrow(MoveSaveError);
    s.moveSave(sc!.id, null, sb!.id);
    expect(s.listSaves(b.id).map((x) => x.itemId)).toEqual(["c", "b", "a"]);
    s.db.prepare("UPDATE saves SET ord='a0' WHERE board_id=?").run(b.id);
    const next = s.listSaves(b.id).find((x) => x.id !== sa!.id)!;
    s.moveSave(sa!.id, null, next.id);
    const list = s.listSaves(b.id);
    expect([new Set(list.map((x) => x.order)).size, list[list.findIndex((x) => x.id === sa!.id) + 1]!.id, s.removeSaves([sb!.id]), s.updateBoard(b.id, { title: "Renamed" })!.title]).toEqual([3, next.id, 1, "Renamed"]);

    s.putItem(FIXTURES.recipe);
    s.addMembership({ kitId: "k", itemId: "i", part: null, role: "logo" }); s.addMembership({ kitId: "k", itemId: "i", part: null, role: "mark" });
    expect([s.getItem(FIXTURES.recipe.id), s.listItems().length, s.listMemberships("k").length, s.deleteBoard(b.id), s.listSaves(b.id).length]).toEqual([FIXTURES.recipe, 1, 1, true, 0]);
    const img = { ...FIXTURES.image, id: `u_${hex32("f")}` }; s.putItem(img);
    expect(s.updateBoard(b2.id, { cover: img.id })!.cover).toBe(img.id);
    s.deleteItem(img.id);
    expect(s.getBoard(b2.id)!.cover).toBeNull();
    s.close();
  });

  it("caches one Store per DB file on globalThis with busy_timeout", () => {
    const dir = temps.make("stash-shared-");
    vi.stubEnv("STASH_DB", join(dir, "shared.db")); vi.stubEnv("STASH_CANVAS_DB", join(dir, "canvas.db")); vi.stubEnv("STASH_STORE_MEDIA", join(dir, "store"));
    const a = data.getStore(fixtureScope()), shared = (globalThis as Record<symbol, Map<string, { scopes: Map<string, Store> }>>)[Symbol.for("stash.data.store")]!;
    expect([data.getStore(fixtureScope()), shared.get(process.env.STASH_DB!)!.scopes.get(JSON.stringify([a.scope.workspaceId, a.scope.userId])), Object.values(data.getIdentityStore().db.prepare("PRAGMA busy_timeout").get()!)[0]]).toEqual([a, a, 5000]);
    a.close(); shared.delete(process.env.STASH_DB!);
  });

  it.skipIf(process.env.STASH_CI_NO_LIBRARY === "1")("keeps existing refs to deleted user items editable in Google mode while refusing new missing refs", () => {
    const s = tempStore(), image = { ...FIXTURES.image, id: `u_${hex32("c")}` }; s.putItem(image);
    const step = { ...FIXTURES.recipe.payload.steps[0]!, refs: [{ itemId: image.id, part: null }] };
    const recipe = { ...FIXTURES.recipe, id: `u_${hex32("d")}`, payload: { ...FIXTURES.recipe.payload, steps: [step] } }; s.putItem(recipe);
    process.env.STASH_AUTH_MODE = "google";
    expect([s.deleteItem(image.id), s.putItem({ ...recipe, title: "Renamed" }).title]).toEqual([{ removedSaves: 0 }, "Renamed"]);
    expect(() => s.putItem({ ...recipe, payload: { ...recipe.payload, steps: [step, { ...step, n: 2, refs: [{ itemId: `u_${hex32("e")}`, part: null }] }] } })).toThrow(expect.objectContaining({ status: 404 }));
    s.close();
  });

  it("defaults dataHome, honours overrides, and refuses writes into dataHome (including symlinks)", () => {
    const dir = temps.make("stash-config-"), home = join(dir, "library-data");
    mkdirSync(home); symlinkSync(home, join(dir, "link-to-home"));
    vi.stubEnv("STASH_DATA_HOME", undefined as unknown as string); delete process.env.STASH_DATA_HOME;
    expect(data.dataHome()).toBe(join(homedir(), "projects", "clones", "stash-library-data"));
    vi.stubEnv("STASH_DATA_HOME", home);
    expect(data.dataHome()).toBe(home);
    for (const bad of [join(home, "stash.db"), join(home, "new", "deep", "canvas.db"), join(dir, "link-to-home", "store"), home])
      expect(() => data.assertOutsideDataHome(bad, "x")).toThrow(data.WritePathError);
    expect(data.assertOutsideDataHome(join(dir, "data", "stash.db"), "x")).toBe(join(dir, "data", "stash.db"));
    expect(() => data.assertOutsideDataHome(join(dir, "library-data-2", "a.db"), "x")).not.toThrow();
    vi.stubEnv("STASH_DB", join(home, "stash.db")); vi.stubEnv("STASH_STORE_MEDIA", join(dir, "link-to-home", "store"));
    for (const fn of [() => data.defaultStorePath(), () => data.storeMediaHome(), () => fixtureStore(join(home, "x.db"))]) expect(fn).toThrow(data.WritePathError);
  });

  function mediaFixture() {
    const base = resolve("../../.tmp"); mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, "media-phase-"));
    vi.stubEnv("STASH_DB", join(dir, "stash.db")); vi.stubEnv("STASH_STORE_MEDIA", join(dir, "store")); vi.stubEnv("STASH_CANVAS_DB", join(dir, "canvas.db"));
    return dir;
  }

  it("enforces store/canvas bootstrap markers, layout matching, and workspaceMediaPath containment", () => {
    const d = mediaFixture(), path = join(d, "stash.db"), db = new DatabaseSync(path);
    db.exec(IDENTITY_SCHEMA + WORKSPACE_SCHEMA); db.prepare("INSERT INTO schema_migrations VALUES (?,?,?,?)").run(TABLES_PHASE_VERSION, "now", "test", ""); db.close();
    expect(() => data.openIdentityStore(path)).toThrow(/store|media/i);
    expect(existsSync(path + "-wal")).toBe(false);
    mkdirSync(join(d, "store", "uploads"), { recursive: true }); writeFileSync(join(d, "store", "uploads", "legacy.png"), "legacy");
    expect(() => data.openIdentityStore(join(d, "fresh.db"))).toThrow(/store|media/i);
    expect(existsSync(join(d, "fresh.db"))).toBe(false);

    const d2 = mediaFixture(), db2 = data.openIdentityStore(join(d2, "stash.db")).db;
    expect([db2.prepare("SELECT version FROM schema_migrations").all().length, existsSync(join(d2, "store", "workspaces", "personal"))]).toEqual([9, true]); // nine receipts, item insights, the assistant ledger, inspiration and restyle included
    db2.close();
    const d3 = mediaFixture(); data.openIdentityStore(join(d3, "stash.db")).db.close();
    expect(() => data.openIdentityStore(join(d2, "stash.db"))).toThrow(/layout/);
    rmSync(join(d3, "store", "workspaces"), { recursive: true });
    expect(() => data.openIdentityStore(join(d3, "stash.db"))).toThrow(/layout/);
    expect(() => new Store({ workspaceId: "personal", userId: "fixture" }, join(d3, "stash.db"))).toThrow(/layout/);

    const d4 = mediaFixture(), legacy = new DatabaseSync(join(d4, "canvas.db"));
    legacy.exec("CREATE TABLE doc_updates(seq INTEGER PRIMARY KEY,name TEXT,data BLOB,created_at INTEGER)"); legacy.close();
    expect(() => data.openIdentityStore(join(d4, "stash.db"))).toThrow(/existing canvas.db/);
    expect([existsSync(join(d4, "stash.db")), existsSync(join(d4, "store", "workspaces"))]).toEqual([false, false]);

    const d5 = mediaFixture();
    expect(data.workspaceMediaPath({ workspaceId: "personal" }, "uploads/a.png")).not.toBe(data.workspaceMediaPath({ workspaceId: "other" }, "uploads/a.png"));
    mkdirSync(join(d5, "store", "workspaces", "personal"), { recursive: true }); mkdirSync(join(d5, "outside"));
    symlinkSync(join(d5, "outside"), join(d5, "store", "workspaces", "personal", "bad"));
    for (const [scope, p] of [[{ workspaceId: "personal" }, "bad/new.png"], [{ workspaceId: "personal" }, "../outside.png"], [{ workspaceId: "personal" }, "%2e%2e/outside.png"], [{ workspaceId: "../other" }, "a.png"]] as const)
      expect(() => data.workspaceMediaPath(scope, p)).toThrow();
    for (const x of [d, d2, d3, d4, d5]) rmSync(x, { recursive: true, force: true });
  });

  it("sweeps only aged unreferenced uploads per workspace, skips corrupt/unknown layouts, and cleans failed inserts", () => {
    const dir = mediaFixture(), identity = data.getIdentityStore(), scope = data.ensurePersonalOwner(identity), db = identity.db;
    db.prepare("INSERT INTO workspaces VALUES ('other','Other',0)").run();
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('other',?,'owner',0,0)").run(scope.userId);
    const a = data.getStore(scope), b = data.getStore({ ...scope, workspaceId: "other" });
    const spy = vi.spyOn(crypto, "randomUUID").mockReturnValue("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    const uA = data.saveUpload(PNG, a), uB = data.saveUpload(PNG, b); spy.mockRestore();
    expect(uA.path).toBe(uB.path);
    db.prepare("UPDATE uploads SET created_at='2000-01-01' WHERE workspace_id='personal'").run();
    db.prepare("INSERT INTO items VALUES (?,?,?,?,?,?,?)").run("personal", scope.userId, "bad", "image", "{", "now", "now");
    data.sweepWorkspaceUploads(identity, Date.now());
    expect([existsSync(join(dir, "store", "workspaces", "personal", uA.path)), existsSync(join(dir, "store", "workspaces", "other", uB.path))]).toEqual([true, true]);
    db.prepare("DELETE FROM items WHERE id='bad'").run();
    mkdirSync(join(dir, "store", "workspaces", "personal", "unknown"));
    data.sweepWorkspaceUploads(identity, Date.now());
    expect(data.uploadExists(uA.path, a)).toBe(true);
    rmSync(join(dir, "store", "workspaces", "personal", "unknown"), { recursive: true });
    data.sweepWorkspaceUploads(identity, Date.now());
    expect([existsSync(join(dir, "store", "workspaces", "personal", uA.path)), existsSync(join(dir, "store", "workspaces", "other", uB.path))]).toEqual([false, true]);

    const spy2 = vi.spyOn(crypto, "randomUUID").mockReturnValue("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    const rA = data.saveUpload(PNG, a), rB = data.saveUpload(PNG, b); spy2.mockRestore();
    a.putItem(data.buildUserItem({ kind: "image", title: "Ref", payload: { media: { root: "store", path: rA.path }, width: 1, height: 1 } }));
    db.prepare("UPDATE uploads SET created_at='2000-01-01'").run();
    expect([data.sweepWorkspaceUploads(identity), data.uploadExists(rA.path, a), data.uploadExists(rB.path, b)]).toEqual([[`other/${uB.path}`, `other/${rB.path}`], true, false]);

    db.exec("CREATE TRIGGER reject_upload BEFORE INSERT ON uploads BEGIN SELECT RAISE(ABORT,'fixture'); END;");
    expect(() => data.saveUpload(PNG, a)).toThrow();
    expect(readdirSync(join(dir, "store", "workspaces", "personal", "uploads"))).toEqual([rA.path.split("/")[1]]);
    a.close(); rmSync(dir, { recursive: true, force: true });
  });
});
