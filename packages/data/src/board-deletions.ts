import { createHash } from "node:crypto";
import { AGENT_CHANGE_ROWS_MAX, MADE_BOARD_ID, StoreAgentChangeSchema, type StoreAgentChange } from "@stash/schema";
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
 *
 * Every successful delete has an undo: a board tree too large to record exactly (more than AGENT_CHANGE_ROWS_MAX
 * saves or boards under one selected board) is refused whole, preview included (413 too_large), and nothing is
 * written. A delete is confirmed against the preview's `digest` (the exact boards and saves it showed); when they
 * changed since, it refuses with 409 `changed` and the new impact, and nothing is written.
 */
export class BoardDeletionError extends Error {
  override readonly name = "BoardDeletionError";
  constructor(readonly status: 400 | 404 | 409 | 410 | 413, readonly code: string, message: string, readonly impact?: BoardDeletionImpact) { super(message); }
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
  /** sha-256 over the boards (id, parent, last change) and save ids above: what a delete is confirmed against. */
  digest: string;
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
  const savesOf = new Map(tree.map((id) => [id, store.listSaves(id)])), saves = [...savesOf.values()].flat();
  const hash = createHash("sha256");
  for (const id of tree) { const b = byId.get(id)!; hash.update(JSON.stringify([id, b.parentId, b.updatedAt, savesOf.get(id)!.map((x) => x.id)])); }
  const impact: BoardDeletionImpact = { boardIds: tree, subBoards: tree.filter((id) => !selected.has(id)).length, removedSaves: saves.length, keptItems: new Set(saves.map((s) => s.itemId)).size, digest: hash.digest("hex") };
  // One recorded change per selected tree: each must fit (the same limit deleteBoardWithChange enforces).
  const treeOf = (root: string) => { const q = [root]; for (let i = 0; i < q.length; i++) q.push(...(children.get(q[i]!) ?? [])); return q; };
  for (const root of roots) {
    const t = treeOf(root), n = t.reduce((sum, id) => sum + (savesOf.get(id)?.length ?? 0), 0);
    if (n > AGENT_CHANGE_ROWS_MAX || t.length > AGENT_CHANGE_ROWS_MAX) throw tooLarge(impact);
  }
  return { roots, ...impact };
}
const tooLarge = (impact: BoardDeletionImpact) => new BoardDeletionError(413, "too_large", `This would remove more than ${AGENT_CHANGE_ROWS_MAX.toLocaleString("en-US")} saves at once, too many to undo. Delete smaller boards first.`, impact);

/**
 * Deletes the selection in one transaction and records its undo, confirmed against the preview's `digest`. Anything
 * that cannot be undone exactly is refused before a row is written.
 */
export function deleteBoardsWithUndo(store: Store, boardIds: readonly string[], digest: string | null): Omit<BoardDeletionImpact, "digest"> & { undoId: string } {
  store.ensureAgentFirstTables();
  return store.transaction(() => {
    const plan = previewBoardDeletion(store, boardIds), { roots: _roots, digest: now, ...impact } = plan;
    if (digest !== null && digest !== now) throw new BoardDeletionError(409, "changed", "These boards changed since the preview. Check what will be removed and confirm again.", { ...impact, digest: now });
    let changes: StoreAgentChange[];
    try {
      changes = plan.roots.map((root) => {
        const done = deleteBoardWithChange(store, root);
        if (!done) throw new BoardDeletionError(404, "not_found", `unknown user board ${root}`);
        return done.change;
      });
    } catch (e) {
      // Thrown inside the transaction: everything already deleted rolls back with it.
      if (isAgentChangeTooLargeError(e)) throw tooLarge({ ...impact, digest: now });
      throw e;
    }
    const id = uid("bd");
    store.prepare("INSERT INTO board_deletions (workspace_id, id, created_by, changes_json, impact_json, created_at, undone_at) VALUES (:workspace, ?, :actor, ?, ?, ?, NULL)")
      .run(id, JSON.stringify(changes), JSON.stringify(impact), nowIso());
    return { ...impact, undoId: id };
  });
}

/** Puts back exactly the boards and saves a deletion removed, with their ids and order. */
export function undoBoardDeletion(store: Store, undoId: string): Omit<BoardDeletionImpact, "digest"> {
  store.ensureAgentFirstTables();
  return store.transaction(() => {
    const row = store.prepare("SELECT * FROM board_deletions WHERE workspace_id = :workspace AND id = ?").get(undoId) as Row | undefined;
    if (!row) throw new BoardDeletionError(404, "not_found", "unknown deletion");
    if (row.undone_at != null) throw new BoardDeletionError(410, "already_undone", "this delete was already undone");
    const changes = (JSON.parse(String(row.changes_json)) as unknown[]).map((c) => StoreAgentChangeSchema.parse(c));
    for (const change of [...changes].reverse()) revertAgentChange(store, change);
    store.prepare("UPDATE board_deletions SET undone_at = ? WHERE workspace_id = :workspace AND id = ?").run(nowIso(), undoId);
    releaseMediaHolds(store, mediaHoldIdsOf(changes));
    return JSON.parse(String(row.impact_json)) as Omit<BoardDeletionImpact, "digest">;
  });
}
