/**
 * Board merge and duplicate with an impact preview (`?preview=1` answers the impact and changes nothing).
 * Only user boards (this store) take part: library boards are read-only and are never merged or deleted.
 * Owner: Maker-B.
 */
import { generateKeyBetween } from "fractional-indexing";
import {
  DuplicateBoardInputSchema,
  MergeBoardsInputSchema,
  type DuplicateBoardInput,
  type DuplicateImpact,
  type MergeBoardsInput,
  type MergeImpact,
  type Save,
} from "@stash/schema";
import type { Store } from "./store";

/** A merge or duplicate that cannot run (the route answers `status`). */
export class BoardToolError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
  }
}

const key = (s: Pick<Save, "itemId" | "part">) => `${s.itemId}\u0000${s.part ?? ""}`;

function userBoard(store: Store, id: string, role: string) {
  const b = store.getBoard(id);
  if (!b) throw new BoardToolError(`unknown user board ${id} (${role}); library boards cannot be merged`, 404);
  return b;
}

/** Appends saves (item, part, note) to a board in the given order inside the caller's transaction. */
function appendSaves(store: Store, boardId: string, saves: readonly Save[], now: string): number {
  const last = store.prepare("SELECT ord FROM saves WHERE workspace_id = :workspace AND board_id = ? ORDER BY ord DESC LIMIT 1").get(boardId) as { ord: string } | undefined;
  let prev = last?.ord ?? null;
  const insert = store.prepare(
    "INSERT INTO saves (workspace_id, created_by, id, board_id, item_id, part, ord, note, saved_at) VALUES (:workspace, :actor, ?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
  );
  let n = 0;
  for (const s of saves) {
    const ord = generateKeyBetween(prev, null);
    const res = insert.run(`s_${crypto.randomUUID().replaceAll("-", "")}`, boardId, s.itemId, s.part, ord, s.note, now);
    if (Number(res.changes) > 0) {
      prev = ord;
      n += 1;
    }
  }
  return n;
}

/**
 * Moves every save of `sourceIds` onto `targetId` (custom order: target first, then each source in the order given),
 * skipping saves the target already holds. With `deleteSources` (default) the source boards are removed. A source
 * with sub-boards is refused: deleting it would delete them too.
 */
export function mergeBoards(store: Store, targetId: string, rawInput: MergeBoardsInput, opts: { preview: boolean }): MergeImpact {
  const input = MergeBoardsInputSchema.parse(rawInput);
  const sourceIds = [...new Set(input.sourceIds)];
  if (sourceIds.includes(targetId)) throw new BoardToolError("a board cannot be merged into itself", 400);
  /** Reads and checks everything the merge depends on. A real run repeats it inside the write transaction. */
  const plan = (): { impact: MergeImpact; toMove: Save[] } => {
    userBoard(store, targetId, "target");
    const sources = sourceIds.map((id) => userBoard(store, id, "source"));
    if (input.deleteSources) {
      const parentOf = (id: string) => store.listBoards().filter((b) => b.parentId === id);
      for (const s of sources) {
        const kids = parentOf(s.id);
        if (kids.length > 0)
          throw new BoardToolError(`"${s.title}" has ${kids.length} sub-board${kids.length === 1 ? "" : "s"}; move or delete them before merging it`, 409);
      }
    }
    const seen = new Set(store.listSaves(targetId).map(key));
    const totalBefore = seen.size;
    const toMove: Save[] = [];
    let duplicates = 0;
    for (const s of sources) {
      for (const save of store.listSaves(s.id)) {
        const k = key(save);
        if (seen.has(k)) duplicates += 1;
        else {
          seen.add(k);
          toMove.push(save);
        }
      }
    }
    return {
      toMove,
      impact: {
        targetId,
        moved: toMove.length,
        duplicates,
        deletedBoards: input.deleteSources ? sourceIds : [],
        totalAfter: totalBefore + toMove.length,
      },
    };
  };
  if (opts.preview) return plan().impact;
  const now = new Date().toISOString();
  return store.transaction(() => {
    // Checked again inside the transaction: a sub-board or a save added since the preview must not be lost.
    const { impact, toMove } = plan();
    appendSaves(store, targetId, toMove, now);
    store.prepare("UPDATE boards SET updated_at = ? WHERE workspace_id = :workspace AND id = ?").run(now, targetId);
    if (input.deleteSources) for (const id of sourceIds) store.prepare("DELETE FROM boards WHERE workspace_id = :workspace AND id = ?").run(id);
    return impact;
  });
}

/** The default title of a copy: "Moodboard copy", then "Moodboard copy 2", ... */
function copyTitle(store: Store, title: string): string {
  const titles = new Set(store.listBoards().map((b) => b.title));
  const base = `${title} copy`.slice(0, 200);
  if (!titles.has(base)) return base;
  for (let n = 2; ; n++) {
    const t = `${title.slice(0, 190)} copy ${n}`;
    if (!titles.has(t)) return t;
  }
}

/**
 * Copies a user board (title, description, privacy, parent, and every save in custom order with its part and note)
 * to a new board. Sub-boards are not copied. Returns the impact; the new board id is in `boardId` after a real run.
 */
export function duplicateBoard(
  store: Store,
  boardId: string,
  rawInput: DuplicateBoardInput,
  opts: { preview: boolean },
): DuplicateImpact & { boardId?: string } {
  const input = DuplicateBoardInputSchema.parse(rawInput);
  const source = store.getBoard(boardId);
  if (!source) throw new BoardToolError(`unknown user board ${boardId}; library boards cannot be duplicated`, 404);
  const title = input.title ?? copyTitle(store, source.title);
  const saves = store.listSaves(boardId);
  const impact: DuplicateImpact = { sourceId: boardId, title, items: saves.length };
  if (opts.preview) return impact;
  const now = new Date().toISOString();
  // The board and its saves are one write: a failure anywhere leaves no empty copy (audit 2026-12-09 #106).
  const copy = store.transaction(() => {
    const created = store.createBoard({ title, description: source.description, parentId: source.parentId, isPrivate: source.isPrivate });
    appendSaves(store, created.id, saves, now);
    if (source.cover) store.prepare("UPDATE boards SET cover = ? WHERE workspace_id = :workspace AND id = ?").run(source.cover, created.id);
    return created;
  });
  return { ...impact, boardId: copy.id };
}
