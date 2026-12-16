import { fixtureScope } from "./fixture-store";
import { fixtureStore } from "./fixture-store";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FIXTURES } from "@stash/schema/fixtures";
import { MoveSaveError, Store } from "../src/store";

const dirs: string[] = [];
function tempStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), "stash-store-"));
  dirs.push(dir);
  return fixtureStore(join(dir, "stash.db"));
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Store", () => {
  it("creates boards and ordered, idempotent saves", () => {
    const s = tempStore();
    const b = s.createBoard({ title: "Type tests" });
    expect(b.origin).toBe("user");
    s.addSaves(b.id, ["a", "b"]);
    s.addSaves(b.id, ["b", "c"]);
    const saves = s.listSaves(b.id);
    expect(saves.map((x) => x.itemId)).toEqual(["a", "b", "c"]);
    expect(s.getBoard(b.id)!.itemCount).toBe(3);
    s.close();
  });

  it("lists the boards that hold each item as a whole-item save (review 2z saved cards)", () => {
    const s = tempStore();
    const a = s.createBoard({ title: "A" });
    const b = s.createBoard({ title: "B" });
    s.addSaves(a.id, ["x", "y"]);
    s.addSaves(b.id, ["x"]);
    s.addSaves(b.id, ["z"], "cover");
    expect(s.savedBoardsOf(["x", "y", "z", "nope", "x"])).toEqual([
      { itemId: "x", boardIds: [a.id, b.id].sort() },
      { itemId: "y", boardIds: [a.id] },
    ]);
    expect(s.savedBoardsOf([])).toEqual([]);
    expect(() => s.savedBoardsOf(Array.from({ length: 101 }, (_, i) => `i${i}`))).toThrow(/at most 100/);
    s.close();
  });

  it("rejects saves to unknown boards", () => {
    const s = tempStore();
    expect(() => s.addSaves("motion", ["a"])).toThrow(/unknown user board/);
    s.close();
  });

  it("round-trips user items through validation", () => {
    const s = tempStore();
    const recipe = FIXTURES.recipe;
    s.putItem(recipe);
    expect(s.getItem(recipe.id)).toEqual(recipe);
    expect(s.listItems()).toHaveLength(1);
    s.close();
  });
});

describe("Store board and save edits", () => {
  it("reorders, removes, updates and deletes", () => {
    const s = tempStore();
    const b = s.createBoard({ title: "Edits" });
    const [a, bb, c] = s.addSaves(b.id, ["a", "b", "c"]);
    s.moveSave(c!.id, null, a!.id);
    expect(s.listSaves(b.id).map((x) => x.itemId)).toEqual(["c", "a", "b"]);
    expect(s.removeSaves([bb!.id])).toBe(1);
    expect(s.updateBoard(b.id, { title: "Renamed" })!.title).toBe("Renamed");
    s.addMembership({ kitId: "k", itemId: "i", part: null, role: "logo" });
    s.addMembership({ kitId: "k", itemId: "i", part: null, role: "mark" });
    expect(s.listMemberships("k")).toHaveLength(1);
    expect(s.deleteBoard(b.id)).toBe(true);
    expect(s.listSaves(b.id)).toHaveLength(0);
    s.close();
  });
});

describe("Store.moveSave neighbours", () => {
  it("rejects null/null on a board with other saves and non-adjacent pairs, and repairs equal keys", () => {
    const s = tempStore();
    const b = s.createBoard({ title: "Order" });
    const [a, bb, c] = s.addSaves(b.id, ["a", "b", "c"]);
    expect(() => s.moveSave(a!.id, null, null)).toThrow(MoveSaveError);
    expect(() => s.moveSave(a!.id, bb!.id, null)).not.toThrow();
    expect(s.listSaves(b.id).map((x) => x.itemId)).toEqual(["b", "a", "c"]);
    // Order is b, a, c: with c taken out, a and b are not in before/after order.
    expect(() => s.moveSave(c!.id, a!.id, bb!.id)).toThrow(MoveSaveError);
    // Only one neighbour: the other side comes from the board.
    s.moveSave(c!.id, null, bb!.id);
    expect(s.listSaves(b.id).map((x) => x.itemId)).toEqual(["c", "b", "a"]);
    // Equal keys from an older write are rewritten before the move.
    const db = (s as unknown as { db: { prepare(q: string): { run(...a: unknown[]): unknown } } }).db;
    db.prepare("UPDATE saves SET ord = 'a0' WHERE board_id = ?").run(b.id);
    const next = s.listSaves(b.id).find((x) => x.id !== a!.id)!;
    s.moveSave(a!.id, null, next.id);
    const list = s.listSaves(b.id);
    expect(new Set(list.map((x) => x.order)).size).toBe(3);
    expect(list[list.findIndex((x) => x.id === a!.id) + 1]!.id).toBe(next.id);
    expect(() => s.moveSave(a!.id, null, null)).toThrow(MoveSaveError);
    s.close();
  });
});

describe("getStore (audit #10)", () => {
  it("keeps one Store per database file on globalThis and sets busy_timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stash-store-"));
    dirs.push(dir);
    const before = process.env.STASH_DB;
    const beforeCanvas=process.env.STASH_CANVAS_DB;
    process.env.STASH_CANVAS_DB=join(dir,"canvas.db");
    const beforeMedia=process.env.STASH_STORE_MEDIA;
    process.env.STASH_STORE_MEDIA=join(dir,"store");
    process.env.STASH_DB = join(dir, "shared.db");
    try {
      const { getStore, getIdentityStore } = await import("../src/store");
      const a = getStore(fixtureScope());
      expect(getStore(fixtureScope())).toBe(a);
      const shared = (globalThis as Record<symbol, Map<string, {scopes: Map<string,Store>}>>)[Symbol.for("stash.data.store")]!;
      expect(shared.get(process.env.STASH_DB)!.scopes.get(JSON.stringify([a.scope.workspaceId,a.scope.userId]))).toBe(a);
      const db = getIdentityStore().db;
      expect(Object.values(db.prepare("PRAGMA busy_timeout").get()!)[0]).toBe(5000);
      a.close();
      shared.delete(process.env.STASH_DB);
    } finally {
      if(beforeCanvas===undefined)delete process.env.STASH_CANVAS_DB;else process.env.STASH_CANVAS_DB=beforeCanvas;
      if (before === undefined) delete process.env.STASH_DB;
      else process.env.STASH_DB = before;
      if(beforeMedia===undefined) delete process.env.STASH_STORE_MEDIA; else process.env.STASH_STORE_MEDIA=beforeMedia;
    }
  });
});

describe("Store.putItem refs to a deleted user item (audit astra-pkg-data-r1-0)", () => {
  const mode = process.env.STASH_AUTH_MODE;
  afterEach(() => {
    if (mode === undefined) delete process.env.STASH_AUTH_MODE;
    else process.env.STASH_AUTH_MODE = mode;
  });

  // The refusal of a missing id looks the id up in stash-library-data, which CI does not have.
  it.skipIf(process.env.STASH_CI_NO_LIBRARY === "1")("in Google mode an item that points at a deleted user item stays editable; a new ref to a missing id is still refused", () => {
    const s = tempStore();
    const image = { ...FIXTURES.image, id: "u_" + "c".repeat(32) };
    s.putItem(image);
    const step = { ...FIXTURES.recipe.payload.steps[0]!, refs: [{ itemId: image.id, part: null }] };
    const recipe = { ...FIXTURES.recipe, id: "u_" + "d".repeat(32), payload: { ...FIXTURES.recipe.payload, steps: [step] } };
    s.putItem(recipe);
    process.env.STASH_AUTH_MODE = "google";
    expect(s.deleteItem(image.id)).toEqual({ removedSaves: 0 });
    expect(s.putItem({ ...recipe, title: "Renamed recipe" }).title).toBe("Renamed recipe");
    expect(s.getItem(recipe.id)!.title).toBe("Renamed recipe");
    const added = { ...step, n: 2, refs: [{ itemId: "u_" + "e".repeat(32), part: null }] };
    expect(() => s.putItem({ ...recipe, payload: { ...recipe.payload, steps: [step, added] } })).toThrow(expect.objectContaining({ status: 404 }));
    expect(s.getItem(recipe.id)!.payload).toEqual(recipe.payload);
  });
});

describe("Store.deleteItem and board covers (audit opus-pkg-data-r2-0)", () => {
  it("clears a board cover that points at the deleted user item", () => {
    const s = tempStore();
    const image = { ...FIXTURES.image, id: "u_" + "f".repeat(32) };
    s.putItem(image);
    const b = s.createBoard({ title: "Covered" });
    expect(s.updateBoard(b.id, { cover: image.id })!.cover).toBe(image.id);
    s.deleteItem(image.id);
    expect(s.getBoard(b.id)!.cover).toBeNull();
  });
});
