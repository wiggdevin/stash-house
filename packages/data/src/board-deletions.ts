import { MADE_BOARD_ID, StoreAgentChangeSchema, type StoreAgentChange } from "@stash/schema";
import { deleteBoardWithChange, isAgentChangeTooLargeError, revertAgentChange } from "./agent-changes";
import { getLibrary } from "./library";
import { type Store } from "./store";
import { mediaHoldIdsOf, releaseMediaHolds } from "./uploads";
import { nowIso, uid } from "./util";

/**
 * Board deletion from the owner's UI with an undo that restores the exact rows: each selected board tree is deleted
 * through deleteBoardWithChange (the typed change an agent run's delete records), and the changes are kept server-side
 * under one id. Undo reverts them newest first in one transaction, and refuses, writing nothing, when anything they
 * touched changed since (UndoConflictError). Library boards and Made cannot be deleted. Smart-board rules, pins and
 * excludes are never deleted with their board, so an undone delete brings a smart board back whole.
 */
export class BoardDeletionError extends Error {
  override readonly name = "BoardDeletionError";
  constructor(readonly status: 400 | 404 | 409 | 410, readonly code: string, message: string) { super(message); }
}
export const isBoardDeletionError = (e: unknown): e is BoardDeletionError => e instanceof BoardDeletionError;

export interface BoardDeletionImpact {
  /** Every board that goes: the selected ones and all boards below them, parents first. */
  boardIds: string[];
  /** Boards below the selection that go with it. */
  subBoards: number;
  /** Saves removed from those boards. */
  removedSaves: number;
  /** Distinct items those saves pointed at. Items are never deleted: they stay in the library. */
  keptItems: number;
}
type Row = Record<string, unknown>;

function libraryBoard(id: string): boolean {
  if (id === MADE_BOARD_ID) return true;
  try { return getLibrary().board(id) !== null; } catch { return false; }
}

/** Validates the selection and works out what deleting it removes. Writes nothing. */
export function previewBoardDeletion(store: Store, boardIds: readonly string[]): BoardDeletionImpact & { roots: string[] } {
  const ids = [...new Set(boardIds)];
  if (!ids.length) throw new BoardDeletionError(400, "bad_input", "choose at least one board");
  const fixed = ids.filter(libraryBoard);
  if (fixed.length) throw new BoardDeletionError(409, "not_deletable", fixed.includes(MADE_BOARD_ID) ? "Made cannot be deleted." : "Library boards cannot be deleted.");
  const all = store.listBoards(), byId = new Map(all.map((b) => [b.id, b]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length) throw new BoardDeletionError(404, "not_found", `unknown user board ${missing[0]}`);
  const children = new Map<string, string[]>();
  for (const b of all) if (b.parentId) children.set(b.parentId, [...(children.get(b.parentId) ?? []), b.id]);
  const selected = new Set(ids), tree: string[] = [], seen = new Set<string>();
  // A selected board below another selected board goes with its parent's tree.
  const under = (id: string): boolean => { let p = byId.get(id)?.parentId ?? null; const v = new Set<string>(); while (p && !v.has(p)) { if (selected.has(p)) return true; v.add(p); p = byId.get(p)?.parentId ?? null; } return false; };
  const roots = ids.filter((id) => !under(id));
  for (const root of roots) { const queue = [root]; for (let i = 0; i < queue.length; i++) { const id = queue[i]!; if (seen.has(id)) continue; seen.add(id); tree.push(id); queue.push(...(children.get(id) ?? [])); } }
  const saves = tree.flatMap((id) => store.listSaves(id));
  return { roots, boardIds: tree, subBoards: tree.filter((id) => !selected.has(id)).length, removedSaves: saves.length, keptItems: new Set(saves.map((s) => s.itemId)).size };
}

/**
 * Deletes the selection in one transaction and records its undo. A tree too large to record exactly (more than
 * AGENT_CHANGE_ROWS_MAX rows of one kind) is still deleted, as the board page always could, but with `undoId: null`.
 */
export function deleteBoardsWithUndo(store: Store, boardIds: readonly string[]): BoardDeletionImpact & { undoId: string | null } {
  store.ensureAgentFirstTables();
  return store.transaction(() => {
    const plan = previewBoardDeletion(store, boardIds), { roots: _roots, ...impact } = plan;
    let changes: StoreAgentChange[];
    try {
      changes = store.transaction(() => plan.roots.map((root) => {
        const done = deleteBoardWithChange(store, root);
        if (!done) throw new BoardDeletionError(404, "not_found", `unknown user board ${root}`);
        return done.change;
      }));
    } catch (e) {
      if (!isAgentChangeTooLargeError(e)) throw e;
      for (const root of plan.roots) store.deleteBoard(root);
      return { ...impact, undoId: null };
    }
    const id = uid("bd");
    store.prepare("INSERT INTO board_deletions (workspace_id, id, created_by, changes_json, impact_json, created_at, undone_at) VALUES (:workspace, ?, :actor, ?, ?, ?, NULL)")
      .run(id, JSON.stringify(changes), JSON.stringify(impact), nowIso());
    return { ...impact, undoId: id };
  });
}

/** Puts back exactly the boards and saves a deletion removed, with their ids and order. */
export function undoBoardDeletion(store: Store, undoId: string): BoardDeletionImpact {
  store.ensureAgentFirstTables();
  return store.transaction(() => {
    const row = store.prepare("SELECT * FROM board_deletions WHERE workspace_id = :workspace AND id = ?").get(undoId) as Row | undefined;
    if (!row) throw new BoardDeletionError(404, "not_found", "unknown deletion");
    if (row.undone_at != null) throw new BoardDeletionError(410, "already_undone", "this delete was already undone");
    const changes = (JSON.parse(String(row.changes_json)) as unknown[]).map((c) => StoreAgentChangeSchema.parse(c));
    for (const change of [...changes].reverse()) revertAgentChange(store, change);
    store.prepare("UPDATE board_deletions SET undone_at = ? WHERE workspace_id = :workspace AND id = ?").run(nowIso(), undoId);
    releaseMediaHolds(store, mediaHoldIdsOf(changes));
    return JSON.parse(String(row.impact_json)) as BoardDeletionImpact;
  });
}
