// LOCAL SHIM for the typed @stash/data wrappers lane 1 is adding (see PR #5, "Needs integrator"), with the
// signatures lane 1 gave: createBoardWithChange, updateBoardWithChange, reorderBoardsWithChange,
// duplicateBoardWithChange and updatePicksWithChange, and the reader readCanvasPickRows. Each wrapper runs the plain
// store write in one transaction and returns lane 1's typed change of the exact rows it changed, so the run's undo
// goes through revertAgentChange: it refuses with a typed conflict (changed, or dependents_added for a sub-board or
// save added to a board it would delete) when the rows are no longer what the run left, and otherwise writes back
// exactly the rows before, absence included. Built only from lane 1's exported row readers and the shared change
// schema. The changes carry no `seq`, `missingItems` or `deletedCanvases` (lane 1's wrappers add them): board rows
// have integer order, nothing these writes touch is placed by key moves or arrivals, and without the other two lane
// 1's undo refuses a pick of a gone item or on a canvas deleted at or after the change, rather than putting it back.
// `change` is null when the write changed nothing. Swap each for the @stash/data wrapper once it lands, and delete
// this file.
import { AgentChangeTooLargeError, duplicateBoard, PickStore, readBoardRow, readBoardSaveRows, readItemPickRows, type Store } from "@stash/data";
import {
  AGENT_CHANGE_ROWS_MAX, StoreAgentChangeSchema, emptyRowDiffSet,
  type Board, type BoardRowSnapshot, type DuplicateBoardInput, type PickRowSnapshot, type RowDiff, type RowDiffSet, type StoreAgentChange,
} from "@stash/schema";

type ShimAction = "create_board" | "update_board" | "reorder_boards" | "update_picks" | "duplicate_board";

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
/** Row diffs between two snapshots of the same rows, keyed by `key`; unchanged rows are left out. */
function diffs<T>(before: readonly T[], after: readonly T[], key: (r: T) => string): RowDiff<T>[] {
  const b = new Map(before.map((r) => [key(r), r])), a = new Map(after.map((r) => [key(r), r])), out: RowDiff<T>[] = [];
  for (const k of new Set([...b.keys(), ...a.keys()])) {
    const x = b.get(k) ?? null, y = a.get(k) ?? null;
    if (!same(x, y)) out.push({ before: x, after: y });
  }
  return out;
}
/** The typed change of these rows, or null when nothing changed. Over lane 1's row limit it throws, as its wrappers do. */
function typedChange(action: ShimAction, rows: Partial<RowDiffSet>): StoreAgentChange | null {
  const full = { ...emptyRowDiffSet(), ...rows };
  const largest = Math.max(...Object.values(full).map((d) => d.length));
  if (largest === 0) return null;
  if (largest > AGENT_CHANGE_ROWS_MAX) throw new AgentChangeTooLargeError(action, largest);
  return StoreAgentChangeSchema.parse({ v: 2, kind: "store", action, rows: full, at: new Date().toISOString() });
}

/** Every user board row of the workspace, exactly as stored. */
const boardRows = (store: Store): BoardRowSnapshot[] =>
  store.listBoards().map((b) => readBoardRow(store, b.id)).filter((r): r is BoardRowSnapshot => r !== null);
/** Every pick row of one canvas, exactly as stored. Stands in for lane 1's readCanvasPickRows. */
export const readCanvasPickRows = (store: Store, canvasId: string): PickRowSnapshot[] =>
  [...new Set(new PickStore(store).list(canvasId).map((p) => p.itemId))].flatMap((itemId) => readItemPickRows(store, itemId).filter((r) => r.canvasId === canvasId));
const pickKey = (r: PickRowSnapshot) => `${r.itemId}\u0000${r.part ?? ""}`;

/** Runs a board write and diffs every board row around it (siblings it renumbered included). */
function aroundBoards<T>(store: Store, action: ShimAction, write: () => T, extra: (result: T) => Partial<RowDiffSet> = () => ({})): { result: T; change: StoreAgentChange | null } {
  return store.transaction(() => {
    const before = boardRows(store), result = write();
    return { result, change: typedChange(action, { boards: diffs(before, boardRows(store), (b) => b.id), ...extra(result) }) };
  });
}

type CreateBoardInput = Parameters<Store["createBoard"]>[0];
type UpdateBoardPatch = Parameters<Store["updateBoard"]>[1];

export function createBoardWithChange(store: Store, input: CreateBoardInput): { board: Board; change: StoreAgentChange | null } {
  const { result, change } = aroundBoards(store, "create_board", () => store.createBoard(input));
  return { board: result, change };
}
export function updateBoardWithChange(store: Store, id: string, patch: UpdateBoardPatch): { board: Board; change: StoreAgentChange | null } | null {
  const { result, change } = aroundBoards(store, "update_board", () => store.updateBoard(id, patch));
  return result ? { board: result, change } : null;
}
export function reorderBoardsWithChange(store: Store, ids: string[], parentId?: string | null): { boards: Board[]; change: StoreAgentChange | null } {
  const { change } = aroundBoards(store, "reorder_boards", () => store.reorderBoards(ids, parentId));
  return { boards: store.listBoards(), change };
}
/** duplicateBoard (not a preview): the new board and its saves, and any board row it renumbered. */
export function duplicateBoardWithChange(store: Store, boardId: string, input: DuplicateBoardInput): ReturnType<typeof duplicateBoard> & { change: StoreAgentChange | null } {
  const { result, change } = aroundBoards(store, "duplicate_board", () => duplicateBoard(store, boardId, input, { preview: false }), (r) => ({
    saves: r.boardId ? readBoardSaveRows(store, r.boardId).map((s) => ({ before: null, after: s })) : [],
  }));
  return { ...result, change };
}
/** Any write to one canvas's picks (add, reorder, role, remove, clear), with the canvas's pick rows diffed around it. */
export function updatePicksWithChange<T>(store: Store, canvasId: string, write: (picks: PickStore) => T): { result: T; change: StoreAgentChange | null } {
  return store.transaction(() => {
    const before = readCanvasPickRows(store, canvasId), result = write(new PickStore(store));
    return { result, change: typedChange("update_picks", { picks: diffs(before, readCanvasPickRows(store, canvasId), pickKey) }) };
  });
}
