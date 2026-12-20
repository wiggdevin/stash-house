import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { parseAgentChange, type StoreAgentChange } from "@stash/schema";
import { PNG, fixtureStore, type FixtureStore } from "./fixture-store";

const dir = mkdtempSync(join(tmpdir(), "stash-retention-"));
process.env.STASH_STORE_MEDIA = join(dir, "store");
const {
  MEDIA_HOLD_TTL_MS, ReceiptStore, UndoConflictError, addSavesWithChange, buildUserItem, deleteSavedItemsWithChange, deleteUploads, holdChangeMedia, previewDeleteSaves,
  releaseMediaHolds, revertAgentChange, saveUpload, setPendingAgentChanges, sweepWorkspaceUploads, uploadExists, uploadPathsOf, uploadPathsOfChange,
} = await import("../src/index");
const { applySync } = await import("../src/savee-sync");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => { setPendingAgentChanges(null); vi.restoreAllMocks(); });

const DAY = 86_400_000;
let n = 0;
const fresh = () => join(mkdtempSync(join(dir, `case-${++n}-`)), "stash.db");
/** An upload older than the sweep's one-day grace, so only a reference keeps it. */
function oldUpload(s: FixtureStore): string {
  const { path } = saveUpload(PNG, s);
  s.db.prepare("UPDATE uploads SET created_at=? WHERE path=?").run(new Date(Date.now() - 3 * DAY).toISOString(), path);
  return path;
}
function savedImage(s: FixtureStore, upload: string) {
  const item = s.putItem(buildUserItem({ kind: "image", title: "Old upload", payload: { media: { root: "store", path: upload }, width: null, height: null } }));
  const board = s.createBoard({ title: "Board" }), [save] = s.addSaves(board.id, [item.id]);
  return { item, board, save: save! };
}
/** The agent batch delete as a run makes it: delete the item, get its exact typed change. */
function agentDelete(s: FixtureStore, upload: string) {
  const { item, board, save } = savedImage(s, upload);
  const { confirmation } = previewDeleteSaves(s, { boardId: board.id, saveIds: [save.id] });
  const { change } = deleteSavedItemsWithChange(s, { boardId: board.id, saveIds: [save.id], confirmation });
  return { item, board, change };
}
const holds = (s: FixtureStore) => s.db.prepare("SELECT id, path FROM media_holds ORDER BY path").all().map((r) => ({ ...r }));
const sweep = (s: FixtureStore, at: number) => sweepWorkspaceUploads({ db: s.db }, at);
const receiptChange = (s: FixtureStore, id: string): StoreAgentChange => {
  const parsed = parseAgentChange(new ReceiptStore(s).get(id)!.changes[0]!);
  if (parsed.version !== 2 || parsed.change.kind !== "store") throw new Error("expected a typed store change");
  return parsed.change;
};
const conflictsOf = (fn: () => unknown) => {
  try { fn(); } catch (e) { if (e instanceof UndoConflictError) return e.conflicts; throw e; }
  throw new Error("expected an undo conflict");
};

describe("uploads an agent change still needs", () => {
  it("keeps an old upload through agent batch delete, sweep, crash, receipt and undo, then lets it go", () => {
    const path = fresh();
    let s = fixtureStore(path);
    const upload = oldUpload(s), later = Date.now() + 2 * DAY;
    const { item, change } = agentDelete(s, upload);
    expect([s.getItem(item.id), change.mediaHoldId, uploadPathsOfChange(change)]).toEqual([null, expect.stringMatching(/^mh_[0-9a-f]{32}$/), [upload]]);
    expect(holds(s)).toEqual([{ id: change.mediaHoldId, path: upload }]);

    // In flight: the change is only in the run's memory and journal; the hold alone keeps the bytes.
    expect([sweep(s, later), deleteUploads([upload], s), uploadExists(upload, s)]).toEqual([[], 0, true]);

    // The server stops before the run ends; the hold was committed with the delete.
    s.close();
    s = fixtureStore(path);
    expect([sweep(s, later), uploadExists(upload, s), holds(s).length]).toEqual([[], true, 1]);

    // Recovery stores the journaled change verbatim; that releases the hold and the receipt keeps the bytes.
    const receipt = new ReceiptStore(s).record({ runId: "r_1", scope: "library", summary: "Deleted item", changes: [JSON.parse(JSON.stringify(change)) as Record<string, unknown>] });
    expect(holds(s)).toEqual([]);
    expect([sweep(s, later), deleteUploads([upload], s), uploadExists(upload, s)]).toEqual([[], 0, true]);

    // Undo brings the item back with its media, still on disk.
    s.transaction(() => { revertAgentChange(s, receiptChange(s, receipt.id)); new ReceiptStore(s).markUndone(receipt.id); });
    expect([uploadPathsOf(s.getItem(item.id)!), uploadExists(upload, s), sweep(s, later)]).toEqual([[upload], true, []]);

    // Control: once nothing references it any more, the same sweep removes it.
    s.deleteItem(item.id);
    expect([sweep(s, later), uploadExists(upload, s)]).toEqual([[`personal/${upload}`], false]);
    s.close();
  });

  it("keeps a held upload for the hold's lifetime when the change never reaches a receipt, then drops the hold", () => {
    const s = fixtureStore(fresh()), upload = oldUpload(s);
    agentDelete(s, upload);
    expect([sweep(s, Date.now() + MEDIA_HOLD_TTL_MS - DAY), uploadExists(upload, s), holds(s).length]).toEqual([[], true, 1]);
    expect([sweep(s, Date.now() + MEDIA_HOLD_TTL_MS + DAY), uploadExists(upload, s), holds(s)]).toEqual([[`personal/${upload}`], false, []]);
    s.close();
  });

  it("protects typed receipts without a hold through the item JSON in their rows", () => {
    const s = fixtureStore(fresh()), upload = oldUpload(s), { change } = agentDelete(s, upload);
    // A receipt written before holds existed: no hold id, no hold row.
    const { mediaHoldId, ...bare } = change;
    expect(releaseMediaHolds(s, [mediaHoldId!])).toBe(1);
    new ReceiptStore(s).record({ runId: "r_2", scope: "library", summary: "Deleted item", changes: [bare as Record<string, unknown>] });
    expect([sweep(s, Date.now() + 2 * DAY), deleteUploads([upload], s), uploadExists(upload, s)]).toEqual([[], 0, true]);
    s.close();
  });

  it("refuses to sweep or delete on an unreadable receipt instead of skipping the rest", () => {
    const s = fixtureStore(fresh()), upload = oldUpload(s);
    s.ensureAgentFirstTables();
    s.db.prepare("INSERT INTO agent_receipts (id, workspace_id, run_id, scope, summary, changes_json, created_at, undone_at) VALUES ('rc_bad', 'personal', 'r_3', 'library', 'x', '[{\"v\":2,\"kind\":\"store\",\"rows\":{\"items\":[{\"before\":{\"json\":\"{not json\"},\"after\":null}]}}]', ?, NULL)").run(new Date().toISOString());
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(sweep(s, Date.now() + 2 * DAY)).toEqual([]);
    expect(() => deleteUploads([upload], s)).toThrow();
    expect(uploadExists(upload, s)).toBe(true);
    s.db.prepare("DELETE FROM agent_receipts WHERE id='rc_bad'").run();
    expect(sweep(s, Date.now() + 2 * DAY)).toEqual([`personal/${upload}`]);
    s.close();
  });

  it("keeps uploads that live runs' pending changes reference, and keeps every upload when they cannot be read", () => {
    const s = fixtureStore(fresh()), upload = oldUpload(s);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const seen: string[] = [];
    setPendingAgentChanges((workspaceId) => { seen.push(workspaceId); return [{ action: "future", media: { root: "store", path: upload } }]; });
    expect([deleteUploads([upload], s), sweep(s, Date.now() + 2 * DAY), uploadExists(upload, s)]).toEqual([0, [], true]);
    expect(new Set(seen)).toEqual(new Set(["personal"]));
    setPendingAgentChanges(() => { throw new Error("run journal folder unreadable"); });
    // Cleanup after a failed save calls deleteUploads: it keeps the file and says so rather than throwing into it.
    warn.mockClear();
    expect([deleteUploads([upload], s), uploadExists(upload, s)]).toEqual([0, true]);
    expect(String(warn.mock.calls[0]?.[1] ?? "")).toContain("run journal folder unreadable");
    expect([sweep(s, Date.now() + 2 * DAY), uploadExists(upload, s)]).toEqual([[], true]);
    setPendingAgentChanges(null);
    expect(sweep(s, Date.now() + 2 * DAY)).toEqual([`personal/${upload}`]);
    s.close();
  });

  it("shares the pending-changes source through globalThis, so a separately bundled copy of the module sees it", async () => {
    const s = fixtureStore(fresh()), upload = oldUpload(s), key = Symbol.for("stash.data.pending-agent-changes");
    // A second, independently loaded copy of uploads.ts stands in for a route bundle with its own @stash/data.
    vi.resetModules();
    const copy = await import("../src/uploads");
    expect([copy.setPendingAgentChanges === setPendingAgentChanges, copy.PENDING_AGENT_CHANGES]).toEqual([false, key]);
    setPendingAgentChanges(() => [{ media: { root: "store", path: upload } }]);
    expect(typeof (globalThis as Record<symbol, unknown>)[key]).toBe("function");
    expect([copy.deleteUploads([upload], s), copy.sweepWorkspaceUploads({ db: s.db }, Date.now() + 2 * DAY), uploadExists(upload, s)]).toEqual([0, [], true]);
    copy.setPendingAgentChanges(null);
    expect(deleteUploads([upload], s)).toBe(1);
    s.close();
  });
});

describe("references kept as text", () => {
  it("keeps an upload that a trash entry references through item JSON stored as text, at any depth", () => {
    const s = fixtureStore(fresh()), shallow = oldUpload(s), deep = oldUpload(s), url = oldUpload(s), loose = oldUpload(s);
    const item = (path: string) => buildUserItem({ kind: "image", title: "Trashed", payload: { media: { root: "store", path }, width: null, height: null } });
    const trash = new ReceiptStore(s);
    const a = trash.trashEntity("item", "u_a", { row: { kind: "image", json: JSON.stringify(item(shallow)) } });
    trash.trashEntity("item", "u_b", { wrapped: JSON.stringify({ rows: [{ json: JSON.stringify(item(deep)) }] }) });
    trash.trashEntity("item", "u_c", { row: { json: JSON.stringify({ payload: { poster: `/media/store/${url}` } }) }, note: "{not json" });
    const later = Date.now() + 2 * DAY;
    expect([deleteUploads([shallow, deep, url], s), sweep(s, later)]).toEqual([0, [`personal/${loose}`]]);
    expect([shallow, deep, url].map((p) => uploadExists(p, s))).toEqual([true, true, true]);
    // Restored from the trash, the entry no longer keeps its media; the item it went back to does, if it holds it.
    s.db.prepare("UPDATE trash_entries SET restored_at=? WHERE id=?").run(new Date().toISOString(), a.id);
    expect(sweep(s, later)).toEqual([`personal/${shallow}`]);
    s.close();
  });

  it("walks text nested tens of thousands of levels deep in trash, receipts and pending changes without overflowing", () => {
    const s = fixtureStore(fresh()), inTrash = oldUpload(s), inReceipt = oldUpload(s), inPending = oldUpload(s), loose = oldUpload(s);
    const DEPTH = 50_000, deep = (path: string) => `${"[".repeat(DEPTH)}${JSON.stringify({ root: "store", path })}${"]".repeat(DEPTH)}`;
    const at = new Date().toISOString();
    const typed = (path: string, id: string) => ({
      v: 2, kind: "store", action: "delete_items",
      rows: { boards: [], saves: [], memberships: [], picks: [], chromes: [], items: [{ before: { id, kind: "link", json: deep(path), createdBy: "x", createdAt: at, updatedAt: at }, after: null }] },
    });
    new ReceiptStore(s).trashEntity("item", "u_deep", { row: { json: deep(inTrash) } });
    new ReceiptStore(s).record({ runId: "r_8", scope: "library", summary: "x", changes: [typed(inReceipt, "u_00000000000000000000000000000008")] });
    setPendingAgentChanges(() => [typed(inPending, "u_00000000000000000000000000000009")]);
    expect([deleteUploads([inTrash, inReceipt, inPending], s), sweep(s, Date.now() + 2 * DAY)]).toEqual([0, [`personal/${loose}`]]);
    expect([inTrash, inReceipt, inPending].map((p) => uploadExists(p, s))).toEqual([true, true, true]);
    s.close();
  });

  it("keeps every upload, and says so, when a pending typed change holds item JSON that cannot be read", () => {
    const s = fixtureStore(fresh()), upload = oldUpload(s), at = new Date().toISOString();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const row = { id: "u_0000000000000000000000000000000a", kind: "link", json: "{not json", createdBy: "x", createdAt: at, updatedAt: at };
    setPendingAgentChanges(() => [{ v: 2, kind: "store", action: "delete_items", rows: { boards: [], saves: [], memberships: [], picks: [], chromes: [], items: [{ before: row, after: null }] } }]);
    expect([deleteUploads([upload], s), uploadExists(upload, s)]).toEqual([0, true]);
    expect(String(warn.mock.calls[0]?.[0] ?? "")).toContain("in-flight agent changes cannot be read");
    expect([sweep(s, Date.now() + 2 * DAY), uploadExists(upload, s)]).toEqual([[], true]);
    setPendingAgentChanges(null);
    expect(sweep(s, Date.now() + 2 * DAY)).toEqual([`personal/${upload}`]);
    s.close();
  });

  it("keeps an upload a typed item row names by URL, and does not stop on toolbar text that is not JSON", () => {
    const s = fixtureStore(fresh()), byUrl = oldUpload(s), loose = oldUpload(s), at = new Date().toISOString();
    const row = { id: "u_00000000000000000000000000000001", kind: "link", json: JSON.stringify({ payload: { url: `/w/personal/media/store/${byUrl}` } }), createdBy: "x", createdAt: at, updatedAt: at };
    const chrome = { scopeKey: "default", configJson: "not json", updatedAt: at };
    const rows = { boards: [], items: [{ before: row, after: null }], saves: [], memberships: [], picks: [], chromes: [{ before: chrome, after: null }] };
    new ReceiptStore(s).record({ runId: "r_5", scope: "library", summary: "x", changes: [{ v: 2, kind: "store", action: "delete_items", rows }] });
    expect([sweep(s, Date.now() + 2 * DAY), uploadExists(byUrl, s), uploadExists(loose, s)]).toEqual([[`personal/${loose}`], true, false]);
    s.close();
  });
});

describe("legacy changes", () => {
  it("hold their uploads through a restart before the pending source is registered, until a receipt has them", () => {
    const path = fresh();
    let s = fixtureStore(path);
    const upload = oldUpload(s), later = Date.now() + 2 * DAY;
    const legacy = s.transaction(() => holdChangeMedia(s, { action: "update_item", itemId: "u_x", before: { media: { root: "store", path: upload } } }));
    expect([legacy.mediaHoldId, holds(s).map((h) => h.path)]).toEqual([expect.stringMatching(/^mh_[0-9a-f]{32}$/), [upload]]);
    expect(holdChangeMedia(s, legacy)).toBe(legacy);
    expect(holdChangeMedia(s, { action: "rename_board", boardId: "b_1" })).toEqual({ action: "rename_board", boardId: "b_1" });
    s.close();
    s = fixtureStore(path); // restarted: nothing has registered the pending source yet
    expect([sweep(s, later), deleteUploads([upload], s), uploadExists(upload, s)]).toEqual([[], 0, true]);
    new ReceiptStore(s).record({ runId: "r_6", scope: "library", summary: "x", changes: [legacy] });
    expect([holds(s), sweep(s, later), uploadExists(upload, s)]).toEqual([[], [], true]);
    s.close();
  });
});

describe("an undo under way", () => {
  it("keeps an upload only its pending undo record names, and every upload while that record cannot be read", () => {
    const s = fixtureStore(fresh()), upload = oldUpload(s), later = Date.now() + 2 * DAY, receipts = new ReceiptStore(s);
    const r = receipts.record({ runId: "r_9", scope: "library", summary: "x", changes: [{ action: "rename_board", boardId: "b_1" }] });
    expect(receipts.beginUndo(r.id, { rollback: { item: { media: { root: "store", path: upload } } } })).toBe(true);
    expect([sweep(s, later), deleteUploads([upload], s), uploadExists(upload, s)]).toEqual([[], 0, true]);
    expect(receipts.undoPending(r.id)).toEqual({ rollback: { item: { media: { root: "store", path: upload } } } });
    s.db.prepare("UPDATE agent_receipt_undo SET pending_json='{bad' WHERE receipt_id=?").run(r.id);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect([sweep(s, later), uploadExists(upload, s)]).toEqual([[], true]);
    expect(() => deleteUploads([upload], s)).toThrow();
    expect(uploadExists(upload, s)).toBe(true);
    expect(receipts.clearUndo(r.id)).toBe(true);
    expect([sweep(s, later), uploadExists(upload, s)]).toEqual([[`personal/${upload}`], false]);
    s.close();
  });
});

describe("canvas changes", () => {
  it("take a media hold that the typed change keeps, so the shared parser still reads it", () => {
    const s = fixtureStore(fresh()), upload = oldUpload(s);
    const inverse = { kind: "canvas-node-removal", version: 1, removed: ["n1"], cascaded: [], nodes: [{ id: "n1", map: "artboards", data: { src: { root: "store", path: upload } } }], unparented: [], containers: [] };
    const change = { v: 2, kind: "canvas", action: "remove_nodes", canvasId: "cv1", nodeIds: ["n1"], inverse, clocks: { "4242": 3 } };
    const held = s.transaction(() => holdChangeMedia(s, change));
    expect([held.mediaHoldId, holds(s).map((h) => h.path)]).toEqual([expect.stringMatching(/^mh_[0-9a-f]{32}$/), [upload]]);
    const parsed = parseAgentChange(held);
    expect(parsed.version === 2 && parsed.change.kind === "canvas" && [parsed.change.mediaHoldId, parsed.change.clocks]).toEqual([held.mediaHoldId, { "4242": 3 }]);
    new ReceiptStore(s).record({ runId: "r_10", scope: "canvas:cv1", summary: "x", changes: [held] });
    expect([holds(s), sweep(s, Date.now() + 2 * DAY), uploadExists(upload, s)]).toEqual([[], [], true]);
    s.close();
  });
});

describe("cleanup that cannot delete", () => {
  it("keeps a Savee import's files and reports the import failure when its cleanup throws", async () => {
    const s = fixtureStore(fresh()), logs: string[] = [];
    s.ensureAgentFirstTables();
    s.db.prepare("INSERT INTO agent_receipts (id, workspace_id, run_id, scope, summary, changes_json, created_at, undone_at) VALUES ('rc_bad', 'personal', 'r_7', 'library', 'x', 'not json', ?, NULL)").run(new Date().toISOString());
    vi.spyOn(s, "putItem").mockImplementation(() => { throw new Error("disk full"); });
    const save = { id: "0".repeat(23) + "1", name: "One", url: "https://savee.com/i/s1/", is_private: false, media: { thumbnail: `https://dm.savee-cdn.com/asset-image/w420/${"0".repeat(21)}abc.avif`, width: 1, height: 1, type: "image" as const } };
    const plan = { boards: [], skippedBoards: [], saves: [save], heldBack: [], heldBackPrivate: [], inLibrary: new Map<string, string>(), holdPrivateSaves: false };
    const report = await applySync(s, plan as never, { fetcher: async (u) => (u.endsWith(".jpg") ? PNG : null), log: (l) => logs.push(l) });
    expect(report.failed).toEqual([{ saveId: save.id, url: save.url, reason: "disk full" }]);
    expect(logs.some((l) => l.startsWith(`kept the files of ${save.url}`))).toBe(true);
    const kept = s.db.prepare("SELECT path FROM uploads").all().map((r) => String(r.path));
    expect([kept.length, kept.every((p) => uploadExists(p, s))]).toEqual([1, true]);
    s.close();
  });
});

describe("a change whose transaction never committed", () => {
  it("leaves no hold, releases nothing, and undo refuses it with a typed conflict", () => {
    const s = fixtureStore(fresh()), upload = oldUpload(s), { board, save } = savedImage(s, upload);
    const { confirmation } = previewDeleteSaves(s, { boardId: board.id, saveIds: [save.id] });
    let ghost: StoreAgentChange | undefined;
    expect(() => s.transaction(() => {
      ghost = deleteSavedItemsWithChange(s, { boardId: board.id, saveIds: [save.id], confirmation }).change;
      throw new Error("server stopped before commit");
    })).toThrow("server stopped before commit");
    expect([ghost!.mediaHoldId, holds(s), s.getSave(save.id)?.id]).toEqual([expect.stringMatching(/^mh_/), [], save.id]);
    // The journal admitted it, so recovery records it: releasing a hold that never committed changes nothing.
    const receipt = new ReceiptStore(s).record({ runId: "r_4", scope: "library", summary: "Deleted item", changes: [ghost as unknown as Record<string, unknown>] });
    const before = s.db.prepare("SELECT * FROM items ORDER BY id").all().map((r) => ({ ...r }));
    expect(conflictsOf(() => revertAgentChange(s, receiptChange(s, receipt.id))).map((c) => c.code)).toEqual(["already_undone"]);
    expect(s.db.prepare("SELECT * FROM items ORDER BY id").all().map((r) => ({ ...r }))).toEqual(before);

    // A change that only created rows cannot tell "never happened" from "removed since": a typed missing conflict.
    let added: StoreAgentChange | undefined;
    expect(() => s.transaction(() => { added = addSavesWithChange(s, board.id, ["lib_00"]).change; throw new Error("stop"); })).toThrow("stop");
    expect(conflictsOf(() => revertAgentChange(s, added!)).map((c) => c.code)).toEqual(["missing"]);
    expect(s.listSaves(board.id).map((x) => x.id)).toEqual([save.id]);
    s.close();
  });
});
