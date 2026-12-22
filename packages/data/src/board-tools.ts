import { generateKeyBetween } from "fractional-indexing";
import { DuplicateBoardInputSchema, MergeBoardsInputSchema, type DuplicateBoardInput, type DuplicateImpact, type MergeBoardsInput, type MergeImpact, type Save } from "@stash/schema";
import { SMART_REFUSALS, readSmartBoard } from "./smart-boards";
import type { Store } from "./store";
import { nowIso, uid } from "./util";

export class BoardToolError extends Error { constructor(message: string, readonly status: 400 | 404 | 409) { super(message); } }
const key = (s: Pick<Save, "itemId" | "part">) => `${s.itemId}\u0000${s.part ?? ""}`;
const userBoard = (store: Store, id: string, role: string) => {
  const b = store.getBoard(id);
  if (!b) throw new BoardToolError(`unknown user board ${id} (${role}); library boards cannot be merged`, 404);
  if (readSmartBoard(store, id)) throw new BoardToolError(SMART_REFUSALS.merge, 409);
  return b;
};

function appendSaves(store: Store, boardId: string, saves: readonly Save[], now: string): void {
  let prev = (store.prepare("SELECT ord FROM saves WHERE workspace_id=:workspace AND board_id=? ORDER BY ord DESC LIMIT 1").get(boardId) as { ord: string } | undefined)?.ord ?? null;
  store.ensureAgentFirstTables(); // row triggers: each new save is its own row instance (row-instances.ts)
  const insert = store.prepare("INSERT INTO saves (workspace_id,created_by,id,board_id,item_id,part,ord,note,saved_at) VALUES (:workspace,:actor,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING");
  for (const s of saves) { const ord = generateKeyBetween(prev, null), id = uid("s"); if (Number(insert.run(id, boardId, s.itemId, s.part, ord, s.note, now).changes) > 0) prev = ord; }
}

export function mergeBoards(store: Store, targetId: string, rawInput: MergeBoardsInput, opts: { preview: boolean }): MergeImpact {
  const input = MergeBoardsInputSchema.parse(rawInput), sourceIds = [...new Set(input.sourceIds)];
  if (sourceIds.includes(targetId)) throw new BoardToolError("a board cannot be merged into itself", 400);
  const plan = (): { impact: MergeImpact; toMove: Save[] } => {
    userBoard(store, targetId, "target");
    const sources = sourceIds.map((id) => userBoard(store, id, "source"));
    if (input.deleteSources) {
      const boards = store.listBoards();
      for (const s of sources) {
        const kids = boards.filter((b) => b.parentId === s.id).length;
        if (kids > 0) throw new BoardToolError(`"${s.title}" has ${kids} sub-board${kids === 1 ? "" : "s"}; move or delete them before merging it`, 409);
      }
    }
    const seen = new Set(store.listSaves(targetId).map(key)), totalBefore = seen.size, toMove: Save[] = [];
    let duplicates = 0;
    for (const s of sources) for (const save of store.listSaves(s.id)) { const k = key(save); if (seen.has(k)) duplicates++; else (seen.add(k), toMove.push(save)); }
    return { toMove, impact: { targetId, moved: toMove.length, duplicates, deletedBoards: input.deleteSources ? sourceIds : [], totalAfter: totalBefore + toMove.length } };
  };
  if (opts.preview) return plan().impact;
  const now = nowIso();
  return store.transaction(() => {
    const { impact, toMove } = plan();
    appendSaves(store, targetId, toMove, now);
    store.prepare("UPDATE boards SET updated_at=? WHERE workspace_id=:workspace AND id=?").run(now, targetId);
    if (input.deleteSources) for (const id of sourceIds) store.prepare("DELETE FROM boards WHERE workspace_id=:workspace AND id=?").run(id);
    return impact;
  });
}

function copyTitle(store: Store, title: string): string {
  const titles = new Set(store.listBoards().map((b) => b.title)), base = `${title} copy`.slice(0, 200);
  if (!titles.has(base)) return base;
  for (let n = 2; ; n++) { const t = `${title.slice(0, 190)} copy ${n}`; if (!titles.has(t)) return t; }
}
export function duplicateBoard(store: Store, boardId: string, rawInput: DuplicateBoardInput, opts: { preview: boolean }): DuplicateImpact & { boardId?: string } {
  const input = DuplicateBoardInputSchema.parse(rawInput), source = store.getBoard(boardId);
  if (!source) throw new BoardToolError(`unknown user board ${boardId}; library boards cannot be duplicated`, 404);
  if (readSmartBoard(store, boardId)) throw new BoardToolError(SMART_REFUSALS.duplicate, 409);
  const title = input.title ?? copyTitle(store, source.title), saves = store.listSaves(boardId), impact: DuplicateImpact = { sourceId: boardId, title, items: saves.length };
  if (opts.preview) return impact;
  const copy = store.transaction(() => {
    const created = store.createBoard({ title, description: source.description, parentId: source.parentId, isPrivate: source.isPrivate });
    appendSaves(store, created.id, saves, nowIso());
    if (source.cover) store.prepare("UPDATE boards SET cover=? WHERE workspace_id=:workspace AND id=?").run(source.cover, created.id);
    return created;
  });
  return { ...impact, boardId: copy.id };
}
