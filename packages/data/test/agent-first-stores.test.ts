import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ChromeStore,
  ComponentStore,
  PickStore,
  ReceiptStore,
  Store,
  StoreAccessError,
  ensureAgentFirstTables,
  ensurePersonalOwner,
  getApprovalRecord,
  openIdentityStore,
  pruneExpiredApprovals,
  retireApprovalRecord,
  saveApprovalRecord,
} from "../src/index";
import { fixtureStore, hex32, tempDirs, type FixtureStore } from "./fixture-store";

const temps = tempDirs();
afterEach(() => temps.clean());

function secondWorkspace(store: FixtureStore): Store {
  const userId = store.scope.userId;
  store.db.prepare("INSERT INTO workspaces VALUES ('other','Other',0)").run();
  store.db
    .prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('other',?,'owner',0,0)")
    .run(userId);
  return new Store({ workspaceId: "other", userId }, store.db);
}

describe("Agent-First Stash House stores", () => {
  it("1. supports board reparenting, cycle prevention, ordering, and reorderBoards", () => {
    const s = fixtureStore();
    const other = secondWorkspace(s);
    const a = s.createBoard({ title: "A" });
    const b = s.createBoard({ title: "B" });
    const c = s.createBoard({ title: "C" });
    const foreign = other.createBoard({ title: "Foreign" });

    expect(s.listBoards().map((x) => x.id)).toEqual([a.id, b.id, c.id]);

    // Reorder in transaction
    expect(s.reorderBoards([c.id, a.id, b.id]).map((x) => x.id)).toEqual([c.id, a.id, b.id]);
    expect(s.listBoards().map((x) => x.id)).toEqual([c.id, a.id, b.id]);
    expect(() => s.reorderBoards([a.id, a.id])).toThrow(/unique/);
    expect(() => s.reorderBoards([a.id, foreign.id])).toThrow(StoreAccessError);

    // Update ord directly
    s.updateBoard(b.id, { ord: 0 });
    s.updateBoard(a.id, { ord: 5 });
    s.updateBoard(c.id, { ord: 10 });
    expect(s.listBoards().map((x) => x.id)).toEqual([b.id, a.id, c.id]);

    // Reparent A -> B -> C (valid chain)
    expect(s.updateBoard(b.id, { parentId: a.id })?.parentId).toBe(a.id);
    expect(s.updateBoard(c.id, { parentId: b.id })?.parentId).toBe(b.id);

    // Reject self-parent, cycle (A -> C), and cross-workspace parent
    expect(() => s.updateBoard(a.id, { parentId: a.id })).toThrow(/own parent/);
    expect(() => s.updateBoard(a.id, { parentId: c.id })).toThrow(/cycle/);
    expect(() => s.updateBoard(a.id, { parentId: foreign.id })).toThrow(StoreAccessError);

    // Unparent to root
    expect(s.updateBoard(c.id, { parentId: null })?.parentId).toBeNull();
    s.close();
  });

  it("2. supports Store.renameCanvas with workspace scoping and deleted_at guard", () => {
    const s = fixtureStore();
    const other = secondWorkspace(s);
    s.registerCanvas("main", "Original");
    other.registerCanvas("main", "Other Canvas");

    expect(s.renameCanvas("main", "  Renamed Canvas  ")).toBe(true);
    expect(s.listCanvases()).toEqual([{ id: "main", title: "Renamed Canvas" }]);
    expect(other.listCanvases()).toEqual([{ id: "main", title: "Other Canvas" }]);
    expect(s.renameCanvas("missing", "Nope")).toBe(false);
    expect(() => s.renameCanvas("main", "   ")).toThrow(/between 1 and 200/);

    expect(s.deleteCanvas("main")).toBe(true);
    expect(s.renameCanvas("main", "After Delete")).toBe(false);
    s.close();
  });

  it("3. persists canvas picks with ordering, parts, roles, clear, and workspace isolation", () => {
    const s = fixtureStore();
    const other = secondWorkspace(s);
    const picks = new PickStore(s);
    const otherPicks = new PickStore(other);

    const p1 = picks.add("c1", { itemId: "item-1", role: "hero" });
    const p2 = picks.add("c1", { itemId: "item-1", part: "crop-a", role: "detail" });
    const p3 = picks.add("c1", { itemId: "item-2" });
    otherPicks.add("c1", { itemId: "item-1", role: "other" });

    expect([p1.part, p1.ord, p2.part, p2.ord, p3.ord]).toEqual([null, 0, "crop-a", 1, 2]);
    expect(picks.list("c1").map((p) => [p.itemId, p.part, p.role])).toEqual([
      ["item-1", null, "hero"],
      ["item-1", "crop-a", "detail"],
      ["item-2", null, null],
    ]);

    // Idempotent re-add updates role without duplicating
    expect(picks.add("c1", { itemId: "item-2", role: "palette" }).role).toBe("palette");
    expect(picks.list("c1")).toHaveLength(3);

    // setRole & remove
    expect(picks.setRole("c1", "item-1", "style", "crop-a")?.role).toBe("style");
    expect(picks.setRole("c1", "missing", "style")).toBeNull();
    expect(picks.remove("c1", "item-1", "crop-a")).toBe(true);
    expect(picks.remove("c1", "item-1", "crop-a")).toBe(false);
    expect(picks.list("c1").map((p) => p.itemId)).toEqual(["item-1", "item-2"]);

    // clear only affects current workspace & canvas
    expect(picks.clear("c1")).toBe(2);
    expect(picks.list("c1")).toEqual([]);
    expect(otherPicks.list("c1")).toHaveLength(1);
    s.close();
  });

  it("4. records undo receipts and recoverable trash entries", () => {
    const s = fixtureStore();
    const other = secondWorkspace(s);
    const receipts = new ReceiptStore(s);
    const otherReceipts = new ReceiptStore(other);

    const r1 = receipts.record({
      runId: "r_1",
      scope: "canvas:main",
      summary: "Placed 2 items",
      changes: [{ op: "place", nodeId: "n1" }],
    });
    const r2 = receipts.record({
      runId: "r_2",
      scope: "library",
      summary: "Renamed board",
      changes: [{ op: "rename_board", boardId: "b1", prev: "Old" }],
    });

    expect(receipts.get(r1.id)).toEqual(r1);
    expect(otherReceipts.get(r1.id)).toBeNull();
    expect(receipts.list("canvas:main").map((r) => r.id)).toEqual([r1.id]);
    expect(receipts.list().map((r) => r.id)).toEqual([r2.id, r1.id]);

    const undone = receipts.markUndone(r1.id);
    expect(undone?.undoneAt).not.toBeNull();
    expect(receipts.markUndone("missing")).toBeNull();
    // Repeated markUndone preserves first timestamp
    expect(receipts.markUndone(r1.id)?.undoneAt).toBe(undone?.undoneAt);

    // Trash & restore
    const trashed = receipts.trashEntity("board", "b_1", { title: "Deleted Board", saves: ["s1"] });
    expect(trashed.restoredAt).toBeNull();
    expect(otherReceipts.restoreTrash(trashed.id)).toBeNull();

    const restored = receipts.restoreTrash<{ title: string; saves: string[] }>(trashed.id);
    expect(restored?.payload).toEqual({ title: "Deleted Board", saves: ["s1"] });
    expect(restored?.restoredAt).not.toBeNull();
    // Cannot double-restore
    expect(receipts.restoreTrash(trashed.id)).toBeNull();
    s.close();
  });

  it("5. persists durable generation approval records across DB reopen and prunes expired", () => {
    const dir = temps.make("stash-approvals-");
    const dbPath = join(dir, "stash.db");
    process.env.STASH_STORE_MEDIA = join(dir, "store");

    const id1 = openIdentityStore(dbPath);
    const scope = ensurePersonalOwner(id1);
    const s1 = new Store(scope, id1.db);

    const k1 = `a_${hex32("1")}`;
    const k2 = `a_${hex32("2")}`;
    const kOld = `a_${hex32("3")}`;
    saveApprovalRecord(s1, { key: k1, quote: { provider: "mock", credits: 2 }, expiresAt: "2099-01-01T00:00:00.000Z" });
    saveApprovalRecord(s1, { key: kOld, quote: { provider: "mock", credits: 1 }, expiresAt: "2020-01-01T00:00:00.000Z" });
    expect(retireApprovalRecord(s1, k1, k2)).toBe(true);
    expect(retireApprovalRecord(s1, k1, "a_other")).toBe(false);
    s1.close();

    // Simulate server restart by reopening the same SQLite DB
    const id2 = openIdentityStore(dbPath);
    const s2 = new Store(scope, id2.db);
    const loaded = getApprovalRecord<{ provider: string; credits: number }>(s2, k1);
    expect(loaded).toMatchObject({
      key: k1,
      workspaceId: scope.workspaceId,
      quote: { provider: "mock", credits: 2 },
      retiredBy: k2,
    });
    expect(pruneExpiredApprovals(s2, "2026-12-19T00:00:00.000Z")).toBe(1);
    expect(getApprovalRecord(s2, kOld)).toBeNull();
    expect(getApprovalRecord(s2, k1)).not.toBeNull();
    s2.close();
  });

  it("6. stores and resets declarative canvas chrome configs per workspace and scopeKey", () => {
    const s = fixtureStore();
    const other = secondWorkspace(s);
    const chrome = new ChromeStore(s);
    const otherChrome = new ChromeStore(other);

    expect(chrome.get()).toBeNull();
    const saved = chrome.set({
      version: 1,
      tools: [
        {
          id: "tool-grid",
          name: "Tidy Grid",
          icon: "grid",
          placement: "rail",
          order: 1,
          action: { kind: "prompt", prompt: "Arrange selected items in a tidy grid" },
        },
      ],
    });
    expect(saved.updatedAt).toBeTruthy();
    expect(chrome.get()?.tools.map((t) => t.id)).toEqual(["tool-grid"]);
    expect(chrome.get("canvas:c2")).toBeNull();
    expect(otherChrome.get()).toBeNull();

    chrome.set({ version: 1, tools: [] }, "canvas:c2");
    expect(chrome.get("canvas:c2")?.tools).toEqual([]);
    expect(chrome.reset("default")).toBe(true);
    expect(chrome.reset("default")).toBe(false);
    expect(chrome.get()).toBeNull();
    expect(chrome.get("canvas:c2")).not.toBeNull();
    s.close();
  });

  it("7. creates, versions, lists, updates, and deletes interactive component artifacts", () => {
    const s = fixtureStore();
    const other = secondWorkspace(s);
    const components = new ComponentStore(s);
    const otherComponents = new ComponentStore(other);

    const created = components.create({
      title: "Dial Control",
      runtime: "react",
      code: "export default function Dial() { return <div />; }",
      css: ".dial { color: red; }",
      propsSchema: { type: "object", properties: { value: { type: "number" } } },
      defaultProps: { value: 42 },
      sourceItemId: "item_1",
      interactionModel: { gestures: ["drag"] },
    });
    expect(created.version).toBe(1);
    expect(components.get(created.id)).toEqual(created);
    expect(otherComponents.get(created.id)).toBeNull();

    const v2 = components.update(created.id, {
      title: "Dial Control Pro",
      code: "export default function DialPro() { return <button />; }",
    });
    expect(v2?.version).toBe(2);
    expect(v2?.title).toBe("Dial Control Pro");
    expect(v2?.defaultProps).toEqual({ value: 42 });

    const v3 = components.update(created.id, { runtime: "html", css: "" });
    expect(v3?.version).toBe(3);
    expect(v3?.runtime).toBe("html");
    expect(components.update("missing", { title: "No" })).toBeNull();

    expect(components.list().map((c) => c.id)).toEqual([created.id]);
    expect(components.delete(created.id)).toBe(true);
    expect(components.delete(created.id)).toBe(false);
    expect(components.list()).toEqual([]);

    // ensureAgentFirstTables is safely idempotent
    expect(() => ensureAgentFirstTables(s.db)).not.toThrow();
    expect(() => ensureAgentFirstTables(s.db)).not.toThrow();
    s.close();
  });
});
