/**
 * Board actions on many saves at once (POST /api/saves/batch, CONTRACT.md). Each action is one transaction: every
 * check runs before the first write, and any throw rolls the whole action back. Library items are never deleted;
 * user boards only (the virtual Made board and library boards are read-only).
 */
import { createHash, randomUUID } from "node:crypto";
import { generateKeyBetween } from "fractional-indexing";
import { MADE_BOARD_ID, type DeletePreviewResponse, type Save, type StashItem } from "@stash/schema";
import { StoreAccessError, type Store } from "./store";

export class BatchSavesError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) {
    super(message);
  }
}

const strictWorkspace = () => process.env.STASH_AUTH_MODE === "google";
const STALE = "the board changed: refresh it and try again";
const slot = (s: Pick<Save, "itemId" | "part">) => `${s.itemId}\u0000${s.part ?? ""}`;

function userBoard(store: Store, id: string) {
  if (id === MADE_BOARD_ID) throw new BatchSavesError(409, "the Made board is read-only");
  const board = store.getBoard(id);
  if (!board) throw new BatchSavesError(404, "unknown user board");
  return board;
}

/** The selected saves, all still on `boardId`. A missing or moved save means the client's view is stale. */
function selection(store: Store, boardId: string, saveIds: readonly string[]): Save[] {
  userBoard(store, boardId);
  const saves = saveIds.map((id) => store.getSave(id));
  if (saves.some((s) => !s || s.boardId !== boardId)) throw new BatchSavesError(409, STALE);
  return saves as Save[];
}

/** Same rule as Store.removeSaves: in a shared workspace a member removes only saves they made. */
function assertOwnSaves(store: Store, saveIds: readonly string[]): void {
  if (!strictWorkspace()) return;
  const own = store.prepare("SELECT 1 FROM saves WHERE workspace_id=:workspace AND id=? AND created_by=:actor");
  if (saveIds.some((id) => !own.get(id))) throw new StoreAccessError(403);
}

function deleteSaveRows(store: Store, saveIds: readonly string[]): number {
  const del = store.prepare("DELETE FROM saves WHERE workspace_id=:workspace AND id=?");
  let n = 0;
  for (const id of saveIds) n += Number(del.run(id).changes);
  return n;
}

/**
 * Copy or move saves to another user board. A save whose item+part the destination already holds is not added
 * again (the destination row keeps its note and place). New rows keep the source note and part. Move removes the
 * source saves only after the destination holds every one of them.
 */
export function copyOrMoveSaves(
  store: Store,
  input: { boardId: string; saveIds: readonly string[]; destinationId: string; move: boolean },
): { changed: number; existing: number } {
  return store.transaction(() => {
    if (input.destinationId === input.boardId) throw new BatchSavesError(400, "the destination is the source board");
    userBoard(store, input.destinationId);
    const sources = selection(store, input.boardId, input.saveIds);
    if (input.move) assertOwnSaves(store, input.saveIds);
    const held = store.listSaves(input.destinationId);
    const taken = new Set(held.map(slot));
    let prev = held.at(-1)?.order ?? null;
    const now = new Date().toISOString();
    const insert = store.prepare(
      "INSERT INTO saves (workspace_id, created_by, id, board_id, item_id, part, ord, note, saved_at) VALUES (:workspace, :actor, ?,?,?,?,?,?,?)",
    );
    let added = 0, existing = 0;
    for (const s of sources) {
      if (taken.has(slot(s))) { existing++; continue; }
      const ord = generateKeyBetween(prev, null);
      insert.run(`s_${randomUUID().replaceAll("-", "")}`, input.destinationId, s.itemId, s.part, ord, s.note, input.move ? s.savedAt : now);
      taken.add(slot(s));
      prev = ord;
      added++;
    }
    if (added) store.prepare("UPDATE boards SET updated_at = ? WHERE workspace_id = :workspace AND id = ?").run(now, input.destinationId);
    if (!input.move) return { changed: added, existing };
    return { changed: deleteSaveRows(store, input.saveIds), existing };
  });
}

/** Remove saves from their board. Items and their saves on other boards stay. */
export function removeBoardSaves(store: Store, input: { boardId: string; saveIds: readonly string[] }): { changed: number; existing: number } {
  return store.transaction(() => {
    selection(store, input.boardId, input.saveIds);
    assertOwnSaves(store, input.saveIds);
    return { changed: deleteSaveRows(store, input.saveIds), existing: 0 };
  });
}

type DeleteImpact = DeletePreviewResponse & { itemIds: string[] };

/**
 * What deleting the selected items would remove. Eligible: user items of this workspace selected by a whole-item
 * save. Everything else selected (library items, part-only selections) is skipped. `confirmation` digests the
 * selection and every save that would go, so any change in between makes it stale.
 */
function deleteImpact(store: Store, boardId: string, saveIds: readonly string[]): DeleteImpact {
  const selected = selection(store, boardId, saveIds);
  const userItem = store.prepare("SELECT 1 FROM items WHERE workspace_id=:workspace AND id=?");
  const eligible = [...new Set(selected.filter((s) => s.part === null && userItem.get(s.itemId)).map((s) => s.itemId))].sort();
  const isEligible = new Set(eligible);
  const skipped = [...new Set(selected.map((s) => s.itemId).filter((id) => !isEligible.has(id)))].sort();
  const savesOf = store.prepare("SELECT id, board_id FROM saves WHERE workspace_id=:workspace AND item_id=?");
  const lost = eligible.flatMap((id) => savesOf.all(id) as { id: string; board_id: string }[]);
  const perBoard = new Map<string, number>();
  for (const row of lost) perBoard.set(row.board_id, (perBoard.get(row.board_id) ?? 0) + 1);
  const boards = store.listBoards().filter((b) => perBoard.has(b.id)).map((b) => ({ id: b.id, title: b.title, count: perBoard.get(b.id)! }));
  const confirmation = createHash("sha256")
    .update(JSON.stringify({ boardId, saveIds: [...saveIds].sort(), eligible, skipped, boards, lost: lost.map((r) => r.id).sort() }))
    .digest("hex");
  return { eligible: eligible.length, skipped: skipped.length, boards, confirmation, itemIds: eligible };
}

/** Impact of a delete, with no writes. Deleting items needs the same right as DELETE /api/items/:id. */
export function previewDeleteSaves(store: Store, input: { boardId: string; saveIds: readonly string[] }): DeletePreviewResponse {
  if (strictWorkspace()) store.assertOwner();
  const { itemIds: _ids, ...preview } = deleteImpact(store, input.boardId, input.saveIds);
  return preview;
}

/**
 * Delete the eligible user items of a selection with Store.deleteItem (saves on every board, kit memberships), in
 * one transaction. The impact is recomputed first; 409 when it no longer matches the confirmation. Returns the
 * deleted items so the caller can clean their upload files after the commit.
 */
export function deleteSavedItems(
  store: Store,
  input: { boardId: string; saveIds: readonly string[]; confirmation: string },
): { deleted: number; removedSaves: number; items: StashItem[] } {
  if (strictWorkspace()) store.assertOwner();
  return store.transaction(() => {
    const impact = deleteImpact(store, input.boardId, input.saveIds);
    if (impact.confirmation !== input.confirmation) throw new BatchSavesError(409, "what this delete removes has changed: preview it again");
    const items = impact.itemIds.map((id) => store.getItem(id)!);
    let removedSaves = 0;
    for (const id of impact.itemIds) removedSaves += store.deleteItem(id)!.removedSaves;
    return { deleted: items.length, removedSaves, items };
  });
}
