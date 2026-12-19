import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { parseAgentChange, type StoreAgentChange } from "@stash/schema";
import { PNG, fixtureStore, type FixtureStore } from "./fixture-store";

const dir = mkdtempSync(join(tmpdir(), "stash-retention-"));
process.env.STASH_STORE_MEDIA = join(dir, "store");
const {
  MEDIA_HOLD_TTL_MS, ReceiptStore, UndoConflictError, addSavesWithChange, buildUserItem, deleteSavedItemsWithChange, deleteUploads, previewDeleteSaves,
  releaseMediaHolds, revertAgentChange, saveUpload, setPendingAgentChanges, sweepWorkspaceUploads, uploadExists, uploadPathsOf, uploadPathsOfChange,
} = await import("../src/index");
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

  it("keeps uploads that live runs' pending changes reference, and stops when they cannot be read", () => {
    const s = fixtureStore(fresh()), upload = oldUpload(s);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const seen: string[] = [];
    setPendingAgentChanges((workspaceId) => { seen.push(workspaceId); return [{ action: "future", media: { root: "store", path: upload } }]; });
    expect([deleteUploads([upload], s), sweep(s, Date.now() + 2 * DAY), uploadExists(upload, s)]).toEqual([0, [], true]);
    expect(new Set(seen)).toEqual(new Set(["personal"]));
    setPendingAgentChanges(() => { throw new Error("run journal folder unreadable"); });
    expect(() => deleteUploads([upload], s)).toThrow("run journal folder unreadable");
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
