import { generateKeyBetween } from "fractional-indexing";
import { MADE_BOARD_ID, type DeletePreviewResponse, type Save, type StashItem } from "@stash/schema";
import { SMART_REFUSALS, readSmartBoard } from "./smart-boards";
import { StoreAccessError, type Store } from "./store";
import { nowIso, sha256, strictWorkspace, uid } from "./util";

export class BatchSavesError extends Error { constructor(readonly status: 400 | 404 | 409, message: string) { super(message); } }
const slot = (s: Pick<Save, "itemId" | "part">) => `${s.itemId}\u0000${s.part ?? ""}`;
function userBoard(store: Store, id: string) {
  if (id === MADE_BOARD_ID) throw new BatchSavesError(409, "the Made board is read-only");
  const board = store.getBoard(id);
  if (!board) throw new BatchSavesError(404, "unknown user board");
  return board;
}
function selection(store: Store, boardId: string, saveIds: readonly string[]): Save[] {
  userBoard(store, boardId);
  const saves = saveIds.map((id) => store.getSave(id));
  if (saves.some((s) => !s || s.boardId !== boardId)) throw new BatchSavesError(409, "the board changed: refresh it and try again");
  return saves as Save[];
}
function assertOwnSaves(store: Store, saveIds: readonly string[]): void {
  if (!strictWorkspace()) return;
  const own = store.prepare("SELECT 1 FROM saves WHERE workspace_id=:workspace AND id=? AND created_by=:actor");
  if (saveIds.some((id) => !own.get(id))) throw new StoreAccessError(403);
}
const deleteSaveRows = (store: Store, saveIds: readonly string[]): number => { const del = store.prepare("DELETE FROM saves WHERE workspace_id=:workspace AND id=?"); return saveIds.reduce((n, id) => n + Number(del.run(id).changes), 0); };

export const copyOrMoveSaves = (store: Store, input: { boardId: string; saveIds: readonly string[]; destinationId: string; move: boolean }): { changed: number; existing: number } =>
  store.transaction(() => {
    if (input.destinationId === input.boardId) throw new BatchSavesError(400, "the destination is the source board");
    userBoard(store, input.destinationId);
    if (readSmartBoard(store, input.destinationId)) throw new BatchSavesError(409, SMART_REFUSALS.save);
    const sources = selection(store, input.boardId, input.saveIds);
    if (input.move) assertOwnSaves(store, input.saveIds);
    const held = store.listSaves(input.destinationId), taken = new Set(held.map(slot)), now = nowIso();
    let prev = held.at(-1)?.order ?? null, added = 0, existing = 0;
    store.ensureAgentFirstTables(); // row triggers: each new save is its own row instance (row-instances.ts)
    const insert = store.prepare("INSERT INTO saves (workspace_id,created_by,id,board_id,item_id,part,ord,note,saved_at) VALUES (:workspace,:actor,?,?,?,?,?,?,?)");
    for (const s of sources) {
      if (taken.has(slot(s))) { existing++; continue; }
      const ord = generateKeyBetween(prev, null), id = uid("s");
      // A moved save keeps the time it was first saved; it is a new row on this board all the same.
      insert.run(id, input.destinationId, s.itemId, s.part, ord, s.note, input.move ? s.savedAt : now);
      taken.add(slot(s)); prev = ord; added++;
    }
    if (added) store.prepare("UPDATE boards SET updated_at=? WHERE workspace_id=:workspace AND id=?").run(now, input.destinationId);
    return { changed: input.move ? deleteSaveRows(store, input.saveIds) : added, existing };
  });

export const removeBoardSaves = (store: Store, input: { boardId: string; saveIds: readonly string[] }): { changed: number; existing: number } =>
  store.transaction(() => { selection(store, input.boardId, input.saveIds); assertOwnSaves(store, input.saveIds); return { changed: deleteSaveRows(store, input.saveIds), existing: 0 }; });

function deleteImpact(store: Store, boardId: string, saveIds: readonly string[]): DeletePreviewResponse & { itemIds: string[] } {
  const selected = selection(store, boardId, saveIds), userItem = store.prepare("SELECT 1 FROM items WHERE workspace_id=:workspace AND id=?");
  const eligible = [...new Set(selected.filter((s) => s.part === null && userItem.get(s.itemId)).map((s) => s.itemId))].sort(), isEligible = new Set(eligible);
  const skipped = [...new Set(selected.map((s) => s.itemId).filter((id) => !isEligible.has(id)))].sort();
  const savesOf = store.prepare("SELECT id, board_id FROM saves WHERE workspace_id=:workspace AND item_id=?");
  const lost = eligible.flatMap((id) => savesOf.all(id) as { id: string; board_id: string }[]), perBoard = new Map<string, number>();
  for (const r of lost) perBoard.set(r.board_id, (perBoard.get(r.board_id) ?? 0) + 1);
  const boards = store.listBoards().filter((b) => perBoard.has(b.id)).map((b) => ({ id: b.id, title: b.title, count: perBoard.get(b.id)! }));
  const confirmation = sha256(JSON.stringify({ boardId, saveIds: [...saveIds].sort(), eligible, skipped, boards, lost: lost.map((r) => r.id).sort() }));
  return { eligible: eligible.length, skipped: skipped.length, boards, confirmation, itemIds: eligible };
}
export function previewDeleteSaves(store: Store, input: { boardId: string; saveIds: readonly string[] }): DeletePreviewResponse {
  if (strictWorkspace()) store.assertOwner();
  const { itemIds: _ids, ...preview } = deleteImpact(store, input.boardId, input.saveIds);
  return preview;
}
export function deleteSavedItems(store: Store, input: { boardId: string; saveIds: readonly string[]; confirmation: string }): { deleted: number; removedSaves: number; items: StashItem[] } {
  if (strictWorkspace()) store.assertOwner();
  return store.transaction(() => {
    const impact = deleteImpact(store, input.boardId, input.saveIds);
    if (impact.confirmation !== input.confirmation) throw new BatchSavesError(409, "what this delete removes has changed: preview it again");
    const items = impact.itemIds.map((id) => store.getItem(id)!);
    return { deleted: items.length, removedSaves: impact.itemIds.reduce((n, id) => n + store.deleteItem(id)!.removedSaves, 0), items };
  });
}
