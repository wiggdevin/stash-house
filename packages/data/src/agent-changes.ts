import { generateNKeysBetween } from "fractional-indexing";
import {
  AGENT_CHANGE_ROWS_MAX, CanvasChromeConfigSchema, MADE_BOARD_ID, PICKS_MAX, STORE_CHANGE_ACTIONS, StashItemSchema, StoreAgentChangeSchema, boardRowKey, chromeRowKey, emptyRowDiffSet, itemRowKey,
  membershipRowKey, pickRowKey, saveRowKey,
  type BoardRowSnapshot, type CanvasChromeConfig, type ChromeRowSnapshot, type DeletedCanvas, type ItemRowSnapshot, type KnownDependents, type MembershipRowSnapshot, type MergeBoardsInput, type MergeCopy, type MergeDuplicate,
  type MergeImpact, type PickRowSnapshot, type RowArrival, type RowDiff, type RowDiffSet, type RowEntity, type Save, type SaveRowSnapshot, type StashItem,
  type StoreAgentChange, type StoreChangeAction, type UndoConflict, type UndoCounts, type Board, type DuplicateBoardInput, type DuplicateImpact, type PickRecord,
} from "@stash/schema";
import { MergeBoardsInputSchema } from "@stash/schema";
import { copyOrMoveSaves, deleteSavedItems, removeBoardSaves } from "./batch-saves";
import { ChromeStore } from "./chrome-store";
import { duplicateBoard, mergeBoards } from "./board-tools";
import { PickStore, type AddPickInput } from "./picks-store";
import { getLibrary } from "./library";
import { forgetMovesSince, keepingOrderHistory, readOrderHistory, restoreOrderHistory, type OrderEntity, type RowOrderHistory } from "./order-history";
import { ensureCanvasPickIdentities, ensureItemRowIdentities, ensureRowIdentities, newIdentities, readIdentities, setIdentities } from "./row-identity";
import { StoreAccessError, itemRefs, type Store } from "./store";
import { holdMedia, uploadPathsOfChange } from "./uploads";
import { nowIso, strictWorkspace } from "./util";

/**
 * Exact snapshots, change capture and conflict-checked undo for user-store rows.
 *
 * Each `*WithChange` function runs its existing forward operation inside one transaction and returns, from inside
 * that transaction, a v2 `StoreAgentChange`: the exact before/after rows it touched. `revertAgentChange` restores
 * `before` in one transaction when every touched row still equals `after`, and otherwise throws `UndoConflictError`
 * without writing anything.
 */

type Row = Record<string, unknown>;
const str = (v: unknown): string => String(v);
const optStr = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

// ---------------------------------------------------------------------------------------------------------------
// Row readers (exact, as stored)
// ---------------------------------------------------------------------------------------------------------------

const toBoardRow = (r: Row): BoardRowSnapshot => ({
  id: str(r.id), slug: str(r.slug), title: str(r.title), description: optStr(r.description), cover: optStr(r.cover),
  parentId: optStr(r.parent_id), isPrivate: Number(r.is_private) === 1, ord: Number(r.ord ?? 0),
  createdBy: str(r.created_by), createdAt: str(r.created_at), updatedAt: str(r.updated_at),
});
const toSaveRow = (r: Row): SaveRowSnapshot => ({
  id: str(r.id), boardId: str(r.board_id), itemId: str(r.item_id), part: optStr(r.part), order: str(r.ord), note: optStr(r.note),
  savedAt: str(r.saved_at), createdBy: str(r.created_by),
});
const toItemRow = (r: Row): ItemRowSnapshot => ({
  id: str(r.id), kind: str(r.kind), json: str(r.json), createdBy: str(r.created_by), createdAt: str(r.created_at), updatedAt: str(r.updated_at),
});
/** A kit member's or pick's row identity (row-identity.ts), when it has one: rows from before identities have none until a change reads them. */
const identityOf = (r: Row): { identity?: string } => (r.identity == null ? {} : { identity: str(r.identity) });
const toMembershipRow = (r: Row): MembershipRowSnapshot => ({
  kitId: str(r.kit_id), itemId: str(r.item_id), part: optStr(r.part), role: str(r.role), order: str(r.ord), createdBy: str(r.created_by), ...identityOf(r),
});
/** canvas_picks stores "no part" as ''; snapshots use null like every other row. */
const toPickRow = (r: Row): PickRowSnapshot => ({
  canvasId: str(r.canvas_id), itemId: str(r.item_id), part: r.part === "" || r.part == null ? null : str(r.part),
  role: optStr(r.role), ord: Number(r.ord), createdAt: str(r.created_at), ...identityOf(r),
});
/** Kit member and pick rows with their identities (`m.` and `p.` name their own columns in a WHERE or ORDER BY). */
const MEMBER_ROWS = "SELECT m.*, i.identity AS identity FROM memberships m LEFT JOIN agent_row_identities i ON i.workspace_id=m.workspace_id AND i.entity='membership' " +
  "AND i.row_key=(m.kit_id || char(0) || m.item_id || char(0) || ifnull(m.part,''))";
const PICK_ROWS = "SELECT p.*, i.identity AS identity FROM canvas_picks p LEFT JOIN agent_row_identities i ON i.workspace_id=p.workspace_id AND i.entity='pick' " +
  "AND i.row_key=(p.canvas_id || char(0) || p.item_id || char(0) || p.part)";

export function readBoardRow(store: Store, id: string): BoardRowSnapshot | null {
  store.ensureAgentFirstTables();
  const r = store.prepare("SELECT * FROM boards WHERE workspace_id=:workspace AND id=?").get(id) as Row | undefined;
  return r ? toBoardRow(r) : null;
}
export function readSaveRow(store: Store, id: string): SaveRowSnapshot | null {
  const r = store.prepare("SELECT * FROM saves WHERE workspace_id=:workspace AND id=?").get(id) as Row | undefined;
  return r ? toSaveRow(r) : null;
}
/** A board's saves in board order. */
export const readBoardSaveRows = (store: Store, boardId: string): SaveRowSnapshot[] =>
  (store.prepare("SELECT * FROM saves WHERE workspace_id=:workspace AND board_id=? ORDER BY ord, id").all(boardId) as Row[]).map(toSaveRow);
export const readItemSaveRows = (store: Store, itemId: string): SaveRowSnapshot[] =>
  (store.prepare("SELECT * FROM saves WHERE workspace_id=:workspace AND item_id=? ORDER BY board_id, ord, id").all(itemId) as Row[]).map(toSaveRow);
export function readItemRow(store: Store, id: string): ItemRowSnapshot | null {
  const r = store.prepare("SELECT * FROM items WHERE workspace_id=:workspace AND id=?").get(id) as Row | undefined;
  return r ? toItemRow(r) : null;
}
/** Memberships where the item is the kit or a member. */
export function readItemMembershipRows(store: Store, itemId: string): MembershipRowSnapshot[] {
  store.ensureAgentFirstTables();
  return (store.prepare(`${MEMBER_ROWS} WHERE m.workspace_id=:workspace AND (m.item_id=? OR m.kit_id=?) ORDER BY m.kit_id, m.ord`).all(itemId, itemId) as Row[]).map(toMembershipRow);
}
function readMembershipRow(store: Store, key: Pick<MembershipRowSnapshot, "kitId" | "itemId" | "part">): MembershipRowSnapshot | null {
  store.ensureAgentFirstTables();
  const r = store.prepare(`${MEMBER_ROWS} WHERE m.workspace_id=:workspace AND m.kit_id=? AND m.item_id=? AND ifnull(m.part,'')=?`).get(key.kitId, key.itemId, key.part ?? "") as Row | undefined;
  return r ? toMembershipRow(r) : null;
}
export function readItemPickRows(store: Store, itemId: string): PickRowSnapshot[] {
  store.ensureAgentFirstTables();
  return (store.prepare(`${PICK_ROWS} WHERE p.workspace_id=:workspace AND p.item_id=? ORDER BY p.canvas_id, p.ord`).all(itemId) as Row[]).map(toPickRow);
}
function readPickRow(store: Store, key: Pick<PickRowSnapshot, "canvasId" | "itemId" | "part">): PickRowSnapshot | null {
  store.ensureAgentFirstTables();
  const r = store.prepare(`${PICK_ROWS} WHERE p.workspace_id=:workspace AND p.canvas_id=? AND p.item_id=? AND p.part=?`).get(key.canvasId, key.itemId, key.part ?? "") as Row | undefined;
  return r ? toPickRow(r) : null;
}
/** Every pick on one canvas, in canvas order. */
export function readCanvasPickRows(store: Store, canvasId: string): PickRowSnapshot[] {
  store.ensureAgentFirstTables();
  return (store.prepare(`${PICK_ROWS} WHERE p.workspace_id=:workspace AND p.canvas_id=? ORDER BY p.ord, p.created_at, p.item_id, p.part`).all(canvasId) as Row[]).map(toPickRow);
}
/** Every board of the workspace, by id. */
const readAllBoardRows = (store: Store): BoardRowSnapshot[] => {
  store.ensureAgentFirstTables();
  return (store.prepare("SELECT * FROM boards WHERE workspace_id=:workspace ORDER BY id").all() as Row[]).map(toBoardRow);
};
export function readChromeRow(store: Store, scopeKey: string): ChromeRowSnapshot | null {
  store.ensureAgentFirstTables();
  const r = store.prepare("SELECT scope_key, config_json, updated_at FROM chrome_configs WHERE workspace_id=:workspace AND scope_key=?").get(scopeKey) as Row | undefined;
  return r ? { scopeKey: str(r.scope_key), configJson: str(r.config_json), updatedAt: str(r.updated_at) } : null;
}
const readCoverBoardRows = (store: Store, itemId: string): BoardRowSnapshot[] => {
  store.ensureAgentFirstTables();
  return (store.prepare("SELECT * FROM boards WHERE workspace_id=:workspace AND cover=? ORDER BY id").all(itemId) as Row[]).map(toBoardRow);
};

// ---------------------------------------------------------------------------------------------------------------
// Diff building
// ---------------------------------------------------------------------------------------------------------------

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function diffs<T>(before: readonly T[], after: readonly T[], key: (r: T) => string): RowDiff<T>[] {
  const b = new Map(before.map((r) => [key(r), r])), a = new Map(after.map((r) => [key(r), r])), out: RowDiff<T>[] = [];
  for (const k of new Set([...b.keys(), ...a.keys()])) {
    const x = b.get(k) ?? null, y = a.get(k) ?? null;
    if (!same(x, y)) out.push({ before: x, after: y });
  }
  return out;
}
const dedupe = <T>(rows: readonly T[], key: (r: T) => string): T[] => [...new Map(rows.map((r) => [key(r), r])).values()];
/** The user items (u_<hex>) an item names: what undo has to find again when it puts the item back. */
const userRefsOf = (item: StashItem): string[] => [...new Set(itemRefs(item).filter((r): r is string => !!r && USER_ITEM_ID.test(r)))];
/** Stored item text as a valid StashItem, or null when it is not one. */
function readItem(json: string): StashItem | null {
  try { const parsed = StashItemSchema.safeParse(JSON.parse(json)); return parsed.success ? parsed.data : null; } catch { return null; }
}

/**
 * A change too big to record (more than AGENT_CHANGE_ROWS_MAX rows of one kind). Thrown inside the forward
 * operation's transaction, so nothing is written; the caller may run the plain operation without undo instead.
 */
export class AgentChangeTooLargeError extends Error {
  override readonly name = "AgentChangeTooLargeError";
  readonly status = 413;
  constructor(readonly action: StoreChangeAction, readonly rows: number) {
    super(`${action} would touch ${rows} rows of one kind; at most ${AGENT_CHANGE_ROWS_MAX} can be recorded for undo`);
  }
}
export const isAgentChangeTooLargeError = (e: unknown): e is AgentChangeTooLargeError => e instanceof AgentChangeTooLargeError;

/**
 * Builds the change and, when its rows reference uploads, takes a media hold on them in the caller's transaction:
 * the bytes an undo needs stay on disk until the change is recorded on a receipt (ReceiptStore.record releases it).
 */
function storeChange(
  store: Store, action: StoreChangeAction, rows: Partial<RowDiffSet>, merge?: StoreAgentChange["merge"], pickArrivals?: readonly RowArrival[],
): StoreAgentChange {
  const full = { ...emptyRowDiffSet(), ...rows };
  const largest = Math.max(...Object.values(full).map((d) => d.length), merge?.copies.length ?? 0, merge?.duplicates.length ?? 0);
  if (largest > AGENT_CHANGE_ROWS_MAX) throw new AgentChangeTooLargeError(action, largest);
  const missing = missingItemsOf(store, full), missingBoards = missingBoardsOf(store, full), deletedCanvases = deletedCanvasesOf(store, full);
  const arrivals = [...removedMemberArrivals(store, full), ...(pickArrivals ?? removedPickArrivals(store, full))];
  const change = StoreAgentChangeSchema.parse({
    v: 2, kind: "store", action, rows: full, ...(merge ? { merge } : {}), at: nowIso(),
    ...(missing.length ? { missingItems: missing } : {}), ...(missingBoards.length ? { missingBoards } : {}), seq: nextChangeSeq(store),
    ...(deletedCanvases ? { deletedCanvases } : {}), ...(arrivals.length ? { arrivals } : {}),
  });
  const hold = holdMedia(store, uploadPathsOfChange(change));
  return hold ? { ...change, mediaHoldId: hold } : change;
}
/**
 * User items that rows undo would put back point at but that the store does not hold right after the forward write,
 * and that the change itself does not bring back: they were already gone, so undo restores the reference as it was.
 */
function missingItemsOf(store: Store, rows: RowDiffSet): string[] {
  const back = new Set(rows.items.filter((d) => d.before !== null).map((d) => d.before!.id)), refs = new Set<string>();
  for (const d of rows.saves) if (d.before) refs.add(d.before.itemId);
  for (const d of rows.memberships) if (d.before) { refs.add(d.before.kitId); refs.add(d.before.itemId); }
  for (const d of rows.picks) if (d.before) refs.add(d.before.itemId);
  for (const d of rows.boards) if (d.before?.cover) refs.add(d.before.cover);
  for (const d of rows.items) if (d.before) { const item = readItem(d.before.json); if (item) for (const ref of userRefsOf(item)) refs.add(ref); }
  return [...refs].filter((id) => USER_ITEM_ID.test(id) && !back.has(id) && !readItemRow(store, id)).sort();
}
/**
 * For a change whose undo would put canvas picks back: which of their canvases were soft-deleted already, with the
 * stamp of that deletion, read in the forward transaction. Undefined when undo puts no pick back.
 */
function deletedCanvasesOf(store: Store, rows: RowDiffSet): DeletedCanvas[] | undefined {
  const canvasIds = [...new Set(rows.picks.filter((d) => d.before !== null).map((d) => d.before!.canvasId))].sort();
  if (!canvasIds.length) return undefined;
  const read = store.prepare("SELECT deleted_at FROM canvases WHERE workspace_id=:workspace AND id=? AND deleted_at IS NOT NULL");
  return canvasIds.flatMap((canvasId) => { const r = read.get(canvasId) as Row | undefined; return r ? [{ canvasId, deletedAt: str(r.deleted_at), restores: canvasRestores(store, canvasId) }] : []; });
}
/**
 * Whether a board id an item lists needs no row in the store: the made board, or one of the library's boards (false
 * when the library cannot be read). Any other id is a user board, whatever it looks like (createBoard keeps an id it
 * is given).
 */
function boardOutsideStore(id: string): boolean {
  if (id === MADE_BOARD_ID) return true;
  try { return getLibrary().board(id) !== null; } catch { return false; }
}
/** Boards that item rows undo would put back list in their `boards` while neither the store nor the library holds them (gone already). */
function missingBoardsOf(store: Store, rows: RowDiffSet): string[] {
  const back = new Set(rows.boards.filter((d) => d.before !== null).map((d) => d.before!.id)), listed = new Set<string>();
  for (const d of rows.items) if (d.before) for (const b of readItem(d.before.json)?.boards ?? []) listed.add(b);
  return [...listed].filter((id) => !back.has(id) && !readBoardRow(store, id) && !boardOutsideStore(id)).sort();
}
/** Arrival records (agent_row_arrivals) of these rows: row key -> number. */
function readArrivals(store: Store, entity: "membership" | "pick", rowKeys: readonly string[]): Map<string, number> {
  if (!rowKeys.length) return new Map();
  store.ensureAgentFirstTables();
  const rows = store.prepare("SELECT row_key, after_seq FROM agent_row_arrivals WHERE workspace_id=:workspace AND entity=? AND row_key IN (SELECT value FROM json_each(?))")
    .all(entity, JSON.stringify([...new Set(rowKeys)])) as Row[];
  return new Map(rows.map((r) => [str(r.row_key), Number(r.after_seq)]));
}
/** The arrival of each kit member the change removed, read in its transaction (a removal leaves the record as it was). */
function removedMemberArrivals(store: Store, rows: RowDiffSet): RowArrival[] {
  const gone = rows.memberships.filter((d) => d.before !== null && d.after === null).map((d) => d.before!);
  const seqs = readArrivals(store, "membership", gone.map(membershipRowKey));
  return gone.map((m) => ({ entity: "membership", kitId: m.kitId, itemId: m.itemId, part: m.part, afterSeq: seqs.get(membershipRowKey(m)) ?? null }));
}
/** The arrival of each pick the change removed, for changes that never add a pick (their removals leave the records as they were). */
function removedPickArrivals(store: Store, rows: RowDiffSet): RowArrival[] {
  const gone = rows.picks.filter((d) => d.before !== null && d.after === null).map((d) => d.before!);
  const seqs = readArrivals(store, "pick", gone.map(pickRowKey));
  return gone.map((p) => ({ entity: "pick", canvasId: p.canvasId, itemId: p.itemId, part: p.part, afterSeq: seqs.get(pickRowKey(p)) ?? null }));
}
/** How many times a canvas was put back after a soft delete (Store.restoreCanvas counts each one). */
function canvasRestores(store: Store, canvasId: string): number {
  store.ensureAgentFirstTables();
  const r = store.prepare("SELECT n FROM canvas_restores WHERE workspace_id=:workspace AND canvas_id=?").get(canvasId) as Row | undefined;
  return r ? Number(r.n) : 0;
}
/** The workspace's next change number (agent_change_seq), taken in the caller's transaction. */
function nextChangeSeq(store: Store): number {
  store.ensureAgentFirstTables();
  const r = store.prepare("INSERT INTO agent_change_seq (workspace_id, n) VALUES (:workspace, 1) ON CONFLICT(workspace_id) DO UPDATE SET n = n + 1 RETURNING n").get() as Row;
  return Number(r.n);
}
/** Whether reverting the change would write nothing: no rows, and (for a put-back) no order history to give back. */
export const isStoreChangeEmpty = (c: StoreAgentChange): boolean => Object.values(c.rows).every((d) => d.length === 0) && !c.orderHistory?.length;
const slot = (s: Pick<Save, "itemId" | "part">) => `${s.itemId}\u0000${s.part ?? ""}`;

// ---------------------------------------------------------------------------------------------------------------
// Forward operations that return their change
// ---------------------------------------------------------------------------------------------------------------

/** mergeBoards (non-preview) plus the exact change: new target saves, and the deleted sources with all their saves. */
export function mergeBoardsWithChange(store: Store, targetId: string, rawInput: MergeBoardsInput): { impact: MergeImpact; change: StoreAgentChange } {
  const input = MergeBoardsInputSchema.parse(rawInput), sourceIds = [...new Set(input.sourceIds)];
  return store.transaction(() => {
    const targetBefore = readBoardSaveRows(store, targetId);
    const sources = sourceIds.map((id) => ({ board: readBoardRow(store, id), saves: readBoardSaveRows(store, id) }));
    const impact = mergeBoards(store, targetId, input, { preview: false });
    const targetAfter = readBoardSaveRows(store, targetId), held = new Set(targetBefore.map((s) => s.id));
    const added = targetAfter.filter((s) => !held.has(s.id)), bySlot = new Map(targetAfter.map((s) => [slot(s), s]));
    const heldSlots = new Set(targetBefore.map(slot)), addedIds = new Set(added.map((s) => s.id)), claimed = new Set<string>();
    const copies: MergeCopy[] = [], duplicates: MergeDuplicate[] = [];
    for (const { board, saves } of sources) for (const s of saves) {
      const t = bySlot.get(slot(s));
      if (!board || !t) continue;
      if (!heldSlots.has(slot(s)) && addedIds.has(t.id) && !claimed.has(t.id)) { claimed.add(t.id); copies.push({ sourceBoardId: board.id, sourceSaveId: s.id, targetSaveId: t.id }); }
      else duplicates.push({ sourceBoardId: board.id, sourceSaveId: s.id, targetSaveId: t.id, itemId: s.itemId, part: s.part });
    }
    const gone = input.deleteSources ? sources.filter((s) => s.board && !readBoardRow(store, s.board.id)) : [];
    const change = storeChange(store, "merge_boards", {
      boards: gone.map((s) => ({ before: s.board!, after: null })),
      saves: [...added.map((s) => ({ before: null, after: s })), ...gone.flatMap((s) => s.saves.map((x) => ({ before: x, after: null })))],
    }, { targetId, sourceIds, deleteSources: input.deleteSources, copies, duplicates });
    return { impact, change };
  });
}

/** store.addSaves plus the change: the saves it created (existing slots are left as they were and not recorded). */
export function addSavesWithChange(store: Store, boardId: string, itemIds: string[], part: string | null = null): { saves: Save[]; created: boolean; change: StoreAgentChange } {
  return store.transaction(() => {
    const before = readBoardSaveRows(store, boardId);
    const saves = store.addSaves(boardId, itemIds, part);
    const held = new Set(before.map((s) => s.id)), added = readBoardSaveRows(store, boardId).filter((s) => !held.has(s.id));
    return { saves, created: added.length > 0, change: storeChange(store, "add_saves", { saves: added.map((s) => ({ before: null, after: s })) }) };
  });
}

/**
 * The rows a change touched as they are now, index-aligned with `change.rows` (null where the row is gone): what an
 * undo would overwrite, read in the caller's transaction so it can be kept before the undo writes.
 *
 * `canvasPicks`: every pick, as it is now, on each canvas the change has picks on, by canvas and then as listed. An
 * undo may renumber picks it does not put back (placeRestoredPicks numbers the whole canvas when the restored picks
 * would otherwise tie or interleave), so a caller that keeps rows to put an undo back keeps these too, and puts back
 * each one whose row the undo changed. Saves and kit members need nothing more: undo re-keys only the rows it restores.
 */
export function readChangeRows(store: Store, change: StoreAgentChange): {
  boards: (BoardRowSnapshot | null)[]; items: (ItemRowSnapshot | null)[]; saves: (SaveRowSnapshot | null)[];
  memberships: (MembershipRowSnapshot | null)[]; picks: (PickRowSnapshot | null)[]; chromes: (ChromeRowSnapshot | null)[];
  canvasPicks: PickRowSnapshot[];
} {
  const { boards, items, saves, memberships, picks, chromes } = change.rows, row = <T>(d: RowDiff<T>): T => (d.after ?? d.before)!;
  const canvases = [...new Set(picks.map((d) => row(d).canvasId))].sort();
  return {
    boards: boards.map((d) => readBoardRow(store, row(d).id)), items: items.map((d) => readItemRow(store, row(d).id)),
    saves: saves.map((d) => readSaveRow(store, row(d).id)), memberships: memberships.map((d) => readMembershipRow(store, row(d))),
    picks: picks.map((d) => readPickRow(store, row(d))), chromes: chromes.map((d) => readChromeRow(store, row(d).scopeKey)),
    canvasPicks: canvases.flatMap((id) => readCanvasPickRows(store, id)),
  };
}

/** store.createBoard plus the change: the new board row. */
export function createBoardWithChange(store: Store, input: Parameters<Store["createBoard"]>[0]): { board: Board; change: StoreAgentChange } {
  return store.transaction(() => {
    const board = store.createBoard(input);
    return { board, change: storeChange(store, "create_board", { boards: [{ before: null, after: readBoardRow(store, board.id)! }] }) };
  });
}

/** store.updateBoard plus the change: the board row before and after. Null, with nothing written, when there is no such board. */
export function updateBoardWithChange(store: Store, id: string, patch: Parameters<Store["updateBoard"]>[1]): { board: Board; change: StoreAgentChange } | null {
  return store.transaction(() => {
    const before = readBoardRow(store, id);
    if (!before) return null;
    const board = store.updateBoard(id, patch);
    if (!board) return null;
    return { board, change: storeChange(store, "update_board", { boards: [{ before, after: readBoardRow(store, id)! }] }) };
  });
}

/** store.reorderBoards plus the change: every board row it rewrote (order, parent and stamp), before and after. */
export function reorderBoardsWithChange(store: Store, ids: readonly string[], parentId?: string | null): { boards: Board[]; change: StoreAgentChange } {
  return store.transaction(() => {
    const before = readAllBoardRows(store);
    const boards = store.reorderBoards(ids, parentId);
    return { boards, change: storeChange(store, "reorder_boards", { boards: diffs(before, readAllBoardRows(store), (b) => b.id) }) };
  });
}

/** duplicateBoard (non-preview) plus the change: the new board and every save copied onto it. */
export function duplicateBoardWithChange(store: Store, boardId: string, input: DuplicateBoardInput): { impact: DuplicateImpact; boardId: string; change: StoreAgentChange } {
  return store.transaction(() => {
    const { boardId: copyId, ...impact } = duplicateBoard(store, boardId, input, { preview: false });
    const board = readBoardRow(store, copyId!)!;
    return {
      impact, boardId: board.id,
      change: storeChange(store, "duplicate_board", {
        boards: [{ before: null, after: board }], saves: readBoardSaveRows(store, board.id).map((s) => ({ before: null, after: s })),
      }),
    };
  });
}

/** The pick writes of one canvas (PickStore's, with the canvas fixed), as updatePicksWithChange hands them out. */
export interface CanvasPickWrites {
  readonly canvasId: string;
  list(): PickRecord[];
  add(input: AddPickInput): PickRecord;
  remove(itemId: string, part?: string | null): boolean;
  setRole(itemId: string, role: string | null, part?: string | null): PickRecord | null;
  reorder(items: readonly { itemId: string; part?: string | null }[]): PickRecord[];
  clear(): number;
}
/**
 * Runs `write` against one canvas's picks and returns the change: every pick row of that canvas that `write` added,
 * removed or edited, read before and after it in the same transaction. `write` reaches only this canvas, and must be
 * synchronous: a promise result is refused (nothing written) and the writes stop working once `write` returns.
 */
export function updatePicksWithChange<T>(store: Store, canvasId: string, write: (picks: CanvasPickWrites) => T): { result: T; change: StoreAgentChange } {
  return store.transaction(() => {
    untiePicks(store, [canvasId]);
    // Every pick the change records carries its identity (one from before identities gets one now).
    ensureCanvasPickIdentities(store, [canvasId]);
    const before = readCanvasPickRows(store, canvasId), picks = new PickStore(store);
    const arrivedBefore = readArrivals(store, "pick", before.map(pickRowKey));
    // The writes work only while `write` runs: one kept for later (after an await) would land outside this transaction
    // and outside the change.
    let open = true;
    const live = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A): R => {
      if (!open) throw new Error("updatePicksWithChange: pick writes are only valid while write runs");
      return fn(...args);
    };
    let result: T;
    try {
      // An agent's own reorder keeps the picks' key-move history, as for saves (order-history.ts).
      result = keepingOrderHistory(store, () => write({
        canvasId, list: live(() => picks.list(canvasId)), add: live((input: AddPickInput) => picks.add(canvasId, input)),
        remove: live((itemId: string, part?: string | null) => picks.remove(canvasId, itemId, part)),
        setRole: live((itemId: string, role: string | null, part?: string | null) => picks.setRole(canvasId, itemId, role, part)),
        reorder: live((items: readonly { itemId: string; part?: string | null }[]) => picks.reorder(canvasId, items)), clear: live(() => picks.clear(canvasId)),
      }));
    } finally {
      open = false; // also when write throws: the transaction rolls back, and a write kept from it must not land later
    }
    if (result !== null && typeof result === "object" && typeof (result as { then?: unknown }).then === "function") {
      (result as unknown as PromiseLike<unknown>).then(undefined, () => undefined);
      throw new TypeError("updatePicksWithChange needs a synchronous write; nothing was written");
    }
    keepUntouchedIdentities(store, before, readCanvasPickRows(store, canvasId));
    const after = readCanvasPickRows(store, canvasId), rows = diffs(before, after, pickRowKey);
    return { result, change: storeChange(store, "update_picks", { picks: rows }, undefined, pickArrivalsAcross(store, arrivedBefore, after, rows)) };
  });
}

/**
 * A pick the write removed and added again exactly as it was (the same role, `ord` and creation time) is
 * indistinguishable from one it never touched, so it keeps its identity, as it keeps its arrival (pickArrivalsAcross):
 * the change does not record it, and earlier changes still read it as theirs.
 */
function keepUntouchedIdentities(store: Store, before: readonly PickRowSnapshot[], now: readonly PickRowSnapshot[]): void {
  const was = new Map(before.map((p) => [pickRowKey(p), p])), keep = new Map<string, string>();
  for (const p of now) {
    const b = was.get(pickRowKey(p));
    if (b?.identity && b.identity !== p.identity && same(withoutStamp(b), withoutStamp(p))) keep.set(pickRowKey(p), b.identity);
  }
  setIdentities(store, "pick", keep);
}

/**
 * Arrival records around a write that may remove a pick and add it again (PickStore.add records a new arrival). A pick
 * the write left exactly as it was keeps the record it had. A pick undo would put back as it was (removed, or removed
 * and added again) is returned with the record it had before, for the change's `arrivals`.
 */
function pickArrivalsAcross(store: Store, arrivedBefore: ReadonlyMap<string, number>, after: readonly PickRowSnapshot[], rows: readonly RowDiff<PickRowSnapshot>[]): RowArrival[] {
  const arrivedAfter = readArrivals(store, "pick", after.map(pickRowKey)), changed = new Set(rows.map((d) => pickRowKey((d.after ?? d.before)!)));
  const set = store.prepare("INSERT INTO agent_row_arrivals (workspace_id, entity, row_key, after_seq) VALUES (:workspace, 'pick', ?, ?) ON CONFLICT(workspace_id, entity, row_key) DO UPDATE SET after_seq=excluded.after_seq");
  const drop = store.prepare("DELETE FROM agent_row_arrivals WHERE workspace_id=:workspace AND entity='pick' AND row_key=?");
  for (const p of after) {
    const key = pickRowKey(p), was = arrivedBefore.get(key);
    // Present before and after with the same content: indistinguishable from untouched, so it keeps its arrival.
    if (changed.has(key) || was === arrivedAfter.get(key)) continue;
    if (was === undefined) drop.run(key); else set.run(key, was);
  }
  return rows.filter((d) => d.before !== null && (d.after === null || arrivedBefore.get(pickRowKey(d.before)) !== arrivedAfter.get(pickRowKey(d.before))))
    .map((d) => { const p = d.before!; return { entity: "pick", canvasId: p.canvasId, itemId: p.itemId, part: p.part, afterSeq: arrivedBefore.get(pickRowKey(p)) ?? null }; });
}

/** createItemWithChange was given an item the store already holds (409): creating it would overwrite that item. */
export class ItemExistsError extends Error {
  override readonly name = "ItemExistsError";
  readonly status = 409 as const;
  constructor(readonly itemId: string) { super(`item ${itemId} exists already`); }
}
export const isItemExistsError = (e: unknown): e is ItemExistsError => e instanceof ItemExistsError;

/**
 * store.putItem of a new item plus the exact change: the item row it created and, with `boardId`, the board save added
 * with it. One transaction: an item the store already holds (ItemExistsError) or a board it cannot save to writes
 * nothing.
 */
export function createItemWithChange(store: Store, item: StashItem, boardId?: string): { item: StashItem; saves: Save[]; change: StoreAgentChange } {
  return store.transaction(() => {
    if (readItemRow(store, item.id)) throw new ItemExistsError(item.id);
    const created = store.putItem(item);
    const before = boardId === undefined ? [] : readBoardSaveRows(store, boardId);
    const saves = boardId === undefined ? [] : store.addSaves(boardId, [created.id]);
    const held = new Set(before.map((s) => s.id)), added = boardId === undefined ? [] : readBoardSaveRows(store, boardId).filter((s) => !held.has(s.id));
    return {
      item: created, saves,
      change: storeChange(store, "create_item", { items: [{ before: null, after: readItemRow(store, created.id)! }], saves: added.map((s) => ({ before: null, after: s })) }),
    };
  });
}

/**
 * store.putItem of an edit to an item the store holds, plus the exact change: the item row before and after. One
 * transaction; an item the store does not hold is refused (404) and nothing is written, since this is an edit, never
 * a create (use createItemWithChange). Undo writes the earlier JSON back only while nobody edited the item since.
 */
export function updateItemWithChange(store: Store, item: StashItem): { item: StashItem; change: StoreAgentChange } {
  return store.transaction(() => {
    const before = readItemRow(store, item.id);
    if (!before) throw new StoreAccessError(404);
    const put = store.putItem(item);
    return { item: put, change: storeChange(store, "update_item", { items: [{ before, after: readItemRow(store, item.id)! }] }) };
  });
}

/** store.removeSaves plus the exact removed rows. */
export function removeSavesWithChange(store: Store, saveIds: string[]): { removed: number; change: StoreAgentChange } {
  return store.transaction(() => {
    const rows = dedupe(saveIds.map((id) => readSaveRow(store, id)).filter((r): r is SaveRowSnapshot => r !== null), saveRowKey);
    const removed = store.removeSaves(saveIds);
    const gone = rows.filter((r) => readSaveRow(store, r.id) === null);
    return { removed, change: storeChange(store, "remove_saves", { saves: gone.map((s) => ({ before: s, after: null })) }) };
  });
}

/** removeBoardSaves (batch remove from one board) plus the exact removed rows. */
export function removeBoardSavesWithChange(store: Store, input: { boardId: string; saveIds: readonly string[] }): { changed: number; existing: number; change: StoreAgentChange } {
  return store.transaction(() => {
    const rows = dedupe(input.saveIds.map((id) => readSaveRow(store, id)).filter((r): r is SaveRowSnapshot => r !== null), saveRowKey);
    const res = removeBoardSaves(store, input);
    const gone = rows.filter((r) => readSaveRow(store, r.id) === null);
    return { ...res, change: storeChange(store, "remove_saves", { saves: gone.map((s) => ({ before: s, after: null })) }) };
  });
}

/** copyOrMoveSaves plus the change: new destination saves and, for a move, the removed source rows. */
export function copyOrMoveSavesWithChange(
  store: Store, input: { boardId: string; saveIds: readonly string[]; destinationId: string; move: boolean },
): { changed: number; existing: number; change: StoreAgentChange } {
  return store.transaction(() => {
    const destBefore = new Set(readBoardSaveRows(store, input.destinationId).map((s) => s.id));
    const sources = dedupe(input.saveIds.map((id) => readSaveRow(store, id)).filter((r): r is SaveRowSnapshot => r !== null), saveRowKey);
    const res = copyOrMoveSaves(store, input);
    const added = readBoardSaveRows(store, input.destinationId).filter((s) => !destBefore.has(s.id));
    const gone = input.move ? sources.filter((r) => readSaveRow(store, r.id) === null) : [];
    return {
      ...res,
      change: storeChange(store, input.move ? "move_saves" : "copy_saves", {
        saves: [...added.map((s) => ({ before: null, after: s })), ...gone.map((s) => ({ before: s, after: null }))],
      }),
    };
  });
}

/** store.moveSave plus the order keys it changed (a rebalance can rewrite every key on the board). */
export function moveSaveWithChange(store: Store, saveId: string, before: string | null, after: string | null): { order: string; change: StoreAgentChange } {
  return store.transaction(() => {
    const boardId = readSaveRow(store, saveId)?.boardId;
    const rowsBefore = boardId ? readBoardSaveRows(store, boardId) : [];
    // The agent's own reorder: undoing it puts the save back on its key, so the save's key-move history stays.
    const order = keepingOrderHistory(store, () => store.moveSave(saveId, before, after));
    const rowsAfter = boardId ? readBoardSaveRows(store, boardId) : [];
    return { order, change: storeChange(store, "reorder_save", { saves: diffs(rowsBefore, rowsAfter, saveRowKey) }) };
  });
}

/** Everything deleting an item removes or edits: its row, its saves on any board, memberships, picks, cover boards. */
interface ItemSnapshot { item: ItemRowSnapshot | null; saves: SaveRowSnapshot[]; memberships: MembershipRowSnapshot[]; picks: PickRowSnapshot[]; covers: BoardRowSnapshot[] }
function snapshotItem(store: Store, id: string): ItemSnapshot {
  const item = readItemRow(store, id);
  // Only for an item the delete removes: a missing item writes nothing (Devin's review of 3955844, warning a).
  if (item) {
    untiePicks(store, readItemPickRows(store, id).map((p) => p.canvasId));
    ensureItemRowIdentities(store, [id]);
  }
  return {
    item, saves: readItemSaveRows(store, id), memberships: readItemMembershipRows(store, id),
    picks: readItemPickRows(store, id), covers: readCoverBoardRows(store, id),
  };
}
/** The rows of deleted items' snapshots, read after the delete (a cover board records the cover it lost). */
function itemDeletionRows(store: Store, hit: readonly ItemSnapshot[]): Partial<RowDiffSet> {
  const covers = dedupe(hit.flatMap((s) => s.covers), boardRowKey);
  return {
    items: hit.map((s) => ({ before: s.item!, after: null })),
    saves: dedupe(hit.flatMap((s) => s.saves), saveRowKey).map((s) => ({ before: s, after: null })),
    memberships: dedupe(hit.flatMap((s) => s.memberships), membershipRowKey).map((m) => ({ before: m, after: null })),
    picks: dedupe(hit.flatMap((s) => s.picks), pickRowKey).map((p) => ({ before: p, after: null })),
    boards: covers.map((b) => ({ before: b, after: readBoardRow(store, b.id) })).filter((d) => !same(d.before, d.after)),
  };
}

/**
 * deleteSavedItems plus the change for every item it deleted: the item row, every save of it on any board, its
 * memberships (as kit or member), its canvas picks, and the boards whose cover it was.
 */
export function deleteSavedItemsWithChange(
  store: Store, input: { boardId: string; saveIds: readonly string[]; confirmation: string },
): ReturnType<typeof deleteSavedItems> & { change: StoreAgentChange } {
  return store.transaction(() => {
    const candidates = [...new Set(input.saveIds.map((id) => readSaveRow(store, id)).filter((s): s is SaveRowSnapshot => s !== null && s.part === null).map((s) => s.itemId))];
    const snaps = candidates.map((id) => snapshotItem(store, id));
    const res = deleteSavedItems(store, input), deleted = new Set(res.items.map((i) => i.id));
    const hit = snaps.filter((s) => s.item && deleted.has(s.item.id));
    return { ...res, change: storeChange(store, "delete_items", itemDeletionRows(store, hit)) };
  });
}

/**
 * store.deleteItem plus the same exact rows deleteSavedItemsWithChange records for one item, so its undo brings
 * every save back under its own id. Null (nothing written) when the store holds no such item.
 */
export function deleteItemWithChange(store: Store, id: string): { removedSaves: number; change: StoreAgentChange } | null {
  if (strictWorkspace()) store.assertOwner();
  return store.transaction(() => {
    const snap = snapshotItem(store, id);
    if (!snap.item) return null;
    const res = store.deleteItem(id);
    if (!res) return null;
    return { removedSaves: res.removedSaves, change: storeChange(store, "delete_item", itemDeletionRows(store, [snap])) };
  });
}

/**
 * store.deleteBoard plus the exact rows it removes: the board, every board below it, and every save on them (the
 * delete cascades to all of these). Null (nothing written) when there is no such board. The ids come back parents
 * first.
 */
export function deleteBoardWithChange(store: Store, id: string): { boardIds: string[]; removedSaves: number; change: StoreAgentChange } | null {
  if (strictWorkspace()) store.assertOwner();
  return store.transaction(() => {
    const root = readBoardRow(store, id);
    if (!root) return null;
    const all = (store.prepare("SELECT * FROM boards WHERE workspace_id=:workspace").all() as Row[]).map(toBoardRow);
    const byParent = new Map<string, BoardRowSnapshot[]>();
    for (const b of all) if (b.parentId) byParent.set(b.parentId, [...(byParent.get(b.parentId) ?? []), b]);
    const tree = [root], seen = new Set([root.id]);
    for (let i = 0; i < tree.length; i++) for (const child of byParent.get(tree[i]!.id) ?? []) if (!seen.has(child.id)) { seen.add(child.id); tree.push(child); }
    const saves = tree.flatMap((b) => readBoardSaveRows(store, b.id));
    if (!store.deleteBoard(id)) return null;
    const boards = tree.filter((b) => !readBoardRow(store, b.id)), gone = saves.filter((s) => !readSaveRow(store, s.id));
    return {
      boardIds: boards.map((b) => b.id), removedSaves: gone.length,
      change: storeChange(store, "delete_board", { boards: boards.map((b) => ({ before: b, after: null })), saves: gone.map((s) => ({ before: s, after: null })) }),
    };
  });
}

/**
 * ChromeStore.set plus the exact config row before and after. Saving the config it already holds only moves its
 * stamps, so that records no row: an undo of it must not put the config back over a later edit.
 */
export function setChromeWithChange(store: Store, config: CanvasChromeConfig, scopeKey = "default"): { config: CanvasChromeConfig; change: StoreAgentChange } {
  return store.transaction(() => {
    const before = readChromeRow(store, scopeKey);
    const saved = new ChromeStore(store).set(CanvasChromeConfigSchema.parse(config), scopeKey);
    const edits = diffs(before ? [before] : [], [readChromeRow(store, scopeKey)!], chromeRowKey)
      .filter((d) => !(d.before && d.after && same(chromeContent(d.before), chromeContent(d.after))));
    return { config: saved, change: storeChange(store, "update_chrome", { chromes: edits }) };
  });
}

/** ChromeStore.reset plus the exact config row it removed (an empty change when there was none). */
export function resetChromeWithChange(store: Store, scopeKey = "default"): { reset: boolean; change: StoreAgentChange } {
  return store.transaction(() => {
    const before = readChromeRow(store, scopeKey);
    const reset = new ChromeStore(store).reset(scopeKey);
    return { reset, change: storeChange(store, "reset_chrome", { chromes: before ? [{ before, after: null }] : [] }) };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------------------------------------------

export class UndoConflictError extends Error {
  override readonly name = "UndoConflictError";
  constructor(readonly conflicts: UndoConflict[]) {
    super(conflicts[0]?.message ?? "the change cannot be undone");
  }
}
export const isUndoConflictError = (e: unknown): e is UndoConflictError => e instanceof UndoConflictError;

interface Plan {
  conflicts: UndoConflict[];
  /** What depends on each item and board the revert deletes, right now (see planRevert's `since`). */
  dependents: KnownDependents[];
  apply: () => UndoCounts;
}

const CONFLICT_MAX = 200;
const USER_ITEM_ID = /^u_[0-9a-f]{32}$/;
const label: Record<RowEntity, string> = { board: "board", item: "item", save: "save", membership: "kit membership", pick: "canvas pick", chrome: "toolbar config" };

/**
 * What undo compares and restores. `updatedAt` is bookkeeping, not content (a toolbar config also stamps it inside
 * its JSON). For a row the change edited (before and after both present) only the fields that edit changed count:
 * a later, unrelated edit to the same row neither blocks the undo nor is overwritten by it. A kit member's or pick's
 * `identity` is not content either: it says which row this is, and planRevert compares it on its own (sameRow).
 */
type Content = Record<string, unknown>;
const withoutStamp = (r: object): Content => { const { updatedAt: _stamp, identity: _identity, ...rest } = r as Content; return rest; };
function chromeContent(r: ChromeRowSnapshot): Content {
  try {
    const parsed = JSON.parse(r.configJson) as unknown;
    return { scopeKey: r.scopeKey, config: parsed && typeof parsed === "object" && !Array.isArray(parsed) ? withoutStamp(parsed) : parsed };
  } catch { return { scopeKey: r.scopeKey, config: r.configJson }; }
}
const editedFields = (d: RowDiff<unknown>, content: (r: never) => Content): string[] | null => {
  if (d.before === null || d.after === null) return null;
  const b = content(d.before as never), a = content(d.after as never);
  return Object.keys(b).filter((k) => !same(b[k], a[k]));
};
const project = (c: Content, fields: string[] | null): Content => (fields ? Object.fromEntries(fields.map((k) => [k, c[k]])) : c);

function stateConflict(entity: RowEntity, id: string, current: unknown, after: unknown): UndoConflict {
  if (after === null) return { entity, id, code: "occupied", message: `${label[entity]} ${id} exists again; undo would overwrite it` };
  if (current === null) return { entity, id, code: "missing", message: `${label[entity]} ${id} was removed after this change` };
  return { entity, id, code: "changed", message: `${label[entity]} ${id} was changed after this change` };
}

/** The most undo key moves of one row followed back to the key a change recorded. */
const REKEY_CHAIN_MAX = 64;

function planRevert(store: Store, change: StoreAgentChange): Plan {
  store.ensureAgentFirstTables();
  const conflicts: UndoConflict[] = [], add = (c: UndoConflict) => { if (conflicts.length < CONFLICT_MAX) conflicts.push(c); };
  /**
   * What depends on each item and board the revert deletes, as tagged row keys (`dependents`, for
   * revertAgentChangeWithPutBack to record). `since` keeps only those not in the change's `knownDependents`: a put-back
   * is refused only for dependents added after the undo it puts back.
   */
  const dependents: KnownDependents[] = [];
  const known = new Map((change.knownDependents ?? []).map((d) => [`${d.entity}\u0000${d.id}`, new Set(d.dependents)]));
  const since = (entity: KnownDependents["entity"], id: string, tags: readonly string[]): Set<string> => {
    // Past the schema's caps a dependent is left out, so it refuses the put-back as one added since: never a throw.
    const kept = tags.filter((t) => t.length <= 4096).slice(0, AGENT_CHANGE_ROWS_MAX * 2);
    if (kept.length && dependents.length < AGENT_CHANGE_ROWS_MAX * 2) dependents.push({ entity, id, dependents: kept });
    const was = known.get(`${entity}\u0000${id}`);
    return new Set(was ? tags.filter((t) => !was.has(t)) : tags);
  };
  const { boards, items, saves, memberships, picks, chromes } = change.rows;
  let allBefore = true;
  /**
   * `placed`: position fields (an order key) that do not decide whether a whole row is this change's: an undo may
   * have re-keyed a row it put back (placeRestored), and deleting a row the change created does not depend on where
   * it sits. They are ignored for rows the change removed or created; an edit of them still counts.
   */
  const check = <T extends object>(
    entity: RowEntity, ds: readonly RowDiff<T>[], key: (r: T) => string, read: (r: T) => T | null, content: (r: T) => Content = withoutStamp,
    placed: readonly string[] = [], as: (current: T, target: T) => T | null = (c) => c,
  ) => {
    for (const d of ds) {
      const fields = editedFields(d, content as (r: never) => Content);
      // An edit that changed nothing undo compares (only its stamps moved) has nothing to check or put back.
      if (fields !== null && fields.length === 0) continue;
      const ref = (d.after ?? d.before)!, current = read(ref);
      const norm = (r: T | null) => (r === null ? null : project(content(r), fields));
      const whole = (r: T | null) => { const n = norm(r); return n && fields === null ? Object.fromEntries(Object.entries(n).filter(([k]) => !placed.includes(k))) : n; };
      // `as`: the current row as the target would see it (an order key an earlier undo re-keyed, read as the key it
      // wrote), or null when it is another row on the target's key (sameRow): then the target's row is gone.
      const seenBy = (target: T | null) => (current && target ? as(current, target) : current);
      if (!same(whole(seenBy(d.before)), whole(d.before))) allBefore = false;
      if (!same(whole(seenBy(d.after)), whole(d.after))) add(stateConflict(entity, key(ref), seenBy(d.after), d.after));
    }
  };
  /**
   * A save's, member's or pick's current key (a pick's `ord`) read as `target`'s when undos made after this change only
   * re-keyed it there from that key (placeRestored, placeRestoredPicks). The walk starts at the row's newest key move and takes every move after this change
   * newest first, each one off the key the next newer one started from: a move whose key the row had already left
   * (a reorder since, the agent's or a person's) breaks the chain. A person's reorder also deletes the row's moves,
   * and an undo that writes a row's key back deletes its moves numbered after that undo's change (order-history.ts).
   * A move made before this change, or a change without a number, is never followed, and neither is one made before
   * the row arrived (agent_row_arrivals): that move was an earlier row's on the same key (a kit member or pick added
   * again). An undo that puts the earlier row back gives it back its own arrival, so its moves count again.
   */
  const movesAfter = store.prepare(`SELECT from_key, to_key FROM agent_undo_key_moves WHERE workspace_id=:workspace AND entity=? AND row_key=? AND seq>? ORDER BY seq DESC LIMIT ${REKEY_CHAIN_MAX}`);
  const arrivalOf = store.prepare("SELECT after_seq FROM agent_row_arrivals WHERE workspace_id=:workspace AND entity=? AND row_key=?");
  const asRekeyed = <T extends object>(entity: OrderEntity, rowKey: (r: T) => string, field: keyof T & string) => (current: T, target: T): T => {
    const want = str(target[field]);
    if (change.seq === undefined || str(current[field]) === want) return current;
    const key = rowKey(current), arrived = arrivalOf.get(entity, key) as Row | undefined;
    let k = str(current[field]);
    for (const m of movesAfter.all(entity, key, Math.max(change.seq, arrived ? Number(arrived.after_seq) : -1)) as Row[]) {
      if (str(m.to_key) !== k) return current;
      k = str(m.from_key);
      if (k === want) return { ...current, [field]: target[field] };
    }
    return current;
  };
  /**
   * A kit member or pick is the row the change recorded only while it holds the identity recorded with it
   * (row-identity.ts): another row on the same key, however alike in content, arrival or timing, reads as gone for
   * that record, so the change's own row counts as removed since (Devin's review of 3955844, blockers 2 and 3). Saves
   * have ids of their own.
   */
  const sameRow = <T extends { identity?: string }>(as: (current: T, target: T) => T) => (current: T, target: T): T | null =>
    (target.identity === undefined || current.identity === target.identity ? as(current, target) : null);
  /**
   * For records from before rows had identities: a kit member or pick the change left (`after`) whose arrival record
   * is numbered at or past the change was removed and added again since (Devin's review of d41f8f1, blocker 3).
   */
  const addedAgain = <T extends { identity?: string }>(entity: "membership" | "pick", ds: readonly RowDiff<T>[], rowKey: (r: T) => string): Set<string> => {
    if (change.seq === undefined) return new Set();
    const keys = ds.filter((d) => d.after !== null && d.after.identity === undefined).map((d) => rowKey(d.after!)), arrived = readArrivals(store, entity, keys);
    return new Set(keys.filter((k) => (arrived.get(k) ?? -1) >= change.seq!));
  };
  const membersAgain = addedAgain("membership", memberships, membershipRowKey), picksAgain = addedAgain("pick", picks, pickRowKey);
  // Where a board or pick the change created or removed sits does not count (its `ord` is renumbered by any reorder),
  // as for saves and kit members; an edit of `ord` itself still does.
  check("board", boards, boardRowKey, (r) => readBoardRow(store, r.id), withoutStamp, ["ord"]);
  check("item", items, itemRowKey, (r) => readItemRow(store, r.id));
  check("save", saves, saveRowKey, (r) => readSaveRow(store, r.id), withoutStamp, ["order"], asRekeyed<SaveRowSnapshot>("save", saveRowKey, "order"));
  check("membership", memberships, membershipRowKey, (r) => (membersAgain.has(membershipRowKey(r)) ? null : readMembershipRow(store, r)), withoutStamp, ["order"], sameRow(asRekeyed<MembershipRowSnapshot>("membership", membershipRowKey, "order")));
  check("pick", picks, pickRowKey, (r) => (picksAgain.has(pickRowKey(r)) ? null : readPickRow(store, r)), withoutStamp, ["ord"], sameRow(asRekeyed<PickRowSnapshot>("pick", pickRowKey, "ord")));
  check("chrome", chromes, chromeRowKey, (r) => readChromeRow(store, r.scopeKey), chromeContent);
  // Every row already equals `before`, and at least one row the undo would bring back is back exactly: this change
  // was reverted already. When the change only created rows, their absence cannot tell a revert from a delete, so
  // those stay "missing".
  /**
   * A put-back gives back the order history its undo replaced only while each row it lists still has the history
   * that undo left (`after`: its moves numbered up to the put-back's `seq`, and its arrival record). Otherwise the
   * history moved on since (a person's reorder ended it, the row was added again, another undo wrote its key back),
   * and giving the old history back would lose that (Devin's review of d41f8f1, blocker 2). Moves numbered after
   * the put-back are not compared: applyRevert keeps them for rows it does not write.
   */
  let historyAllBefore = true;
  if (change.orderHistory) {
    if (change.seq === undefined || change.orderHistory.some((e) => !e.after)) {
      historyAllBefore = false;
      add({ entity: "change", id: change.action, code: "unsupported", message: "this put-back was recorded before put-backs kept the order history they check, so it cannot be applied safely" });
    } else for (const entity of ["save", "membership", "pick"] as const) {
      const listed = change.orderHistory.filter((e) => e.entity === entity), now = readOrderHistory(store, entity, listed.map((e) => e.rowKey), change.seq);
      for (const e of listed) {
        const h = now.get(e.rowKey)!;
        if (!sameSnapshot(h, { moves: e.moves, arrival: e.arrival })) historyAllBefore = false;
        if (!sameSnapshot(h, e.after)) add({ entity, id: e.rowKey, code: "changed", message: `the order history of ${label[entity]} ${e.rowKey.replaceAll("\u0000", "/")} changed after this change` });
      }
    }
  }
  const restoresRows = Object.values(change.rows).some((ds) => (ds as RowDiff<unknown>[]).some((d) => d.before !== null)) || !!change.orderHistory?.length;
  if (allBefore && historyAllBefore && restoresRows && conflicts.length > 0) return { conflicts: [{ entity: "change", id: change.action, code: "already_undone", message: "this change was undone already" }], dependents: [], apply: () => { throw new Error("nothing to apply"); } };

  // What exists once the revert is done (for dependency and slot checks).
  const boardsGone = new Set(boards.filter((d) => d.before === null).map((d) => d.after!.id));
  const boardsBack = new Map(boards.filter((d) => d.before !== null).map((d) => [d.before!.id, d.before!]));
  const itemsGone = new Set(items.filter((d) => d.before === null).map((d) => d.after!.id));
  const itemsBack = new Set(items.filter((d) => d.before !== null).map((d) => d.before!.id));
  const savesTouched = new Set(saves.map((d) => saveRowKey((d.after ?? d.before)!)));
  const membershipsTouched = new Set(memberships.map((d) => membershipRowKey((d.after ?? d.before)!)));
  const picksTouched = new Set(picks.map((d) => pickRowKey((d.after ?? d.before)!)));
  const boardExistsAfter = (id: string) => boardsBack.has(id) || (!boardsGone.has(id) && readBoardRow(store, id) !== null);
  const missingBefore = new Set(change.missingItems ?? []), missingBoardsBefore = new Set(change.missingBoards ?? []);
  const itemExistsAfter = (id: string) => {
    if (itemsBack.has(id)) return true;
    if (itemsGone.has(id)) return false;
    if (readItemRow(store, id)) return true;
    // Already gone when the change committed: undo puts the reference back exactly as it stood.
    if (missingBefore.has(id)) return true;
    // A user item (u_<hex>) that is no longer in the store was deleted; library items are checked by the store's rule.
    if (USER_ITEM_ID.test(id)) return false;
    try { store.assertItemReference(id); return true; } catch (e) { if (e instanceof StoreAccessError && e.status === 403) throw e; return false; }
  };
  const members = new Set((store.prepare("SELECT user_id FROM workspace_members WHERE workspace_id=:workspace").all() as Row[]).map((r) => str(r.user_id)));
  const author = (entity: RowEntity, id: string, createdBy: string) => {
    if (!members.has(createdBy)) add({ entity, id, code: "dependency_missing", message: `${label[entity]} ${id} was made by someone no longer in this workspace` });
  };
  /** A row the undo writes back whole (null) or only these fields of (an edit). */
  const writes = <T extends object>(d: RowDiff<T>, content: (r: T) => Content = withoutStamp) => editedFields(d, content as (r: never) => Content);
  const writesAny = (fields: string[] | null, ...names: string[]) => fields === null || names.some((n) => fields.includes(n));
  /** Item JSON the undo writes back, by id: what those items will read as once it is done. */
  const jsonBack = new Map(items.filter((d) => d.before && writesAny(writes(d), "json")).map((d) => [d.before!.id, d.before!.json]));
  const refsIn = (json: string) => { const item = readItem(json); return item ? itemRefs(item) : []; };
  /** Items other than `id` that will still name it once the undo is done (those it deletes or writes back aside, read as written back). */
  const itemsNaming = (id: string): Set<string> => {
    const users = new Set<string>(), named = JSON.stringify(id);
    for (const r of store.prepare("SELECT id, json FROM items WHERE workspace_id=:workspace AND id<>? AND instr(json, ?) > 0").all(id, named) as Row[]) {
      const other = str(r.id);
      if (!itemsGone.has(other) && !jsonBack.has(other) && refsIn(str(r.json)).includes(id)) users.add(other);
    }
    for (const [other, json] of jsonBack) if (other !== id && !itemsGone.has(other) && refsIn(json).includes(id)) users.add(other);
    return users;
  };

  /** Items other than those the undo deletes whose `boards` list names board `id`, items it writes back read as written back. */
  const itemsListingBoard = (id: string): string[] => {
    const users = new Set<string>(), lists = (json: string) => readItem(json)?.boards.includes(id) ?? false;
    for (const r of store.prepare("SELECT id, json FROM items WHERE workspace_id=:workspace AND instr(json, ?) > 0").all(JSON.stringify(id)) as Row[]) {
      const other = str(r.id);
      if (!itemsGone.has(other) && !jsonBack.has(other) && lists(str(r.json))) users.add(other);
    }
    for (const [other, json] of jsonBack) if (!itemsGone.has(other) && lists(json)) users.add(other);
    return [...users].sort();
  };
  for (const d of boards) if (d.before) {
    const b = d.before, fields = writes(d);
    if (fields === null) author("board", b.id, b.createdBy);
    if (writesAny(fields, "parentId") && b.parentId && !boardExistsAfter(b.parentId)) add({ entity: "board", id: b.id, code: "dependency_missing", message: `parent board ${b.parentId} of board ${b.id} is gone` });
    if (writesAny(fields, "slug")) {
      const slugTaken = store.prepare("SELECT id FROM boards WHERE workspace_id=:workspace AND slug=? AND id<>?").get(b.slug, b.id) as Row | undefined;
      if (slugTaken && !boardsGone.has(str(slugTaken.id))) add({ entity: "board", id: b.id, code: "occupied", message: `board link ${b.slug} is now used by board ${str(slugTaken.id)}` });
    }
    if (writesAny(fields, "cover") && b.cover && !itemExistsAfter(b.cover)) add({ entity: "board", id: b.id, code: "dependency_missing", message: `cover item ${b.cover} of board ${b.id} is gone` });
  }
  // The parent each board will have once the undo is done: the one it writes back, or the one the board has now. A
  // board whose written-back parent leads to itself through a parent it has now (a board moved inside it since)
  // would make a loop. A loop made only of parents the undo writes back is older data, put back as it was.
  const parentsBack = new Map(boards.filter((d) => d.before && writesAny(writes(d), "parentId")).map((d) => [d.before!.id, d.before!.parentId]));
  for (const [id, parentId] of parentsBack) {
    const seen = new Set([id]);
    let cursor = parentId, viaNow = false;
    while (cursor && !seen.has(cursor) && seen.size <= 10_000) {
      seen.add(cursor);
      if (parentsBack.has(cursor)) cursor = parentsBack.get(cursor)!;
      else if (boardsGone.has(cursor)) cursor = null;
      else { viaNow = true; cursor = readBoardRow(store, cursor)?.parentId ?? null; }
    }
    if (cursor === id && viaNow) add({ entity: "board", id, code: "dependents_added", message: `board ${parentId} is inside board ${id} now; putting ${id} back under ${parentId} would make a loop` });
  }
  for (const id of boardsGone) {
    const allKids = (store.prepare("SELECT id FROM boards WHERE workspace_id=:workspace AND parent_id=?").all(id) as Row[]).map((r) => str(r.id)).filter((k) => !boardsGone.has(k));
    const allExtra = readBoardSaveRows(store, id).filter((s) => !savesTouched.has(s.id));
    // Items that stay (read as the undo leaves them) and list the board among their boards.
    const allListing = itemsListingBoard(id);
    const added = since("board", id, [...allKids.map((k) => `board:${k}`), ...allExtra.map((s) => `save:${s.id}`), ...allListing.map((i) => `item:${i}`)]);
    const kids = allKids.filter((k) => added.has(`board:${k}`)), extra = allExtra.filter((s) => added.has(`save:${s.id}`)), listing = allListing.filter((i) => added.has(`item:${i}`));
    if (kids.length) add({ entity: "board", id, code: "dependents_added", message: `board ${id} now has sub-board${kids.length === 1 ? "" : "s"} ${kids.slice(0, 3).join(", ")}` });
    if (extra.length) add({ entity: "board", id, code: "dependents_added", message: `board ${id} has ${extra.length} save${extra.length === 1 ? "" : "s"} added after this change` });
    if (listing.length) add({ entity: "board", id, code: "dependents_added", message: `board ${id} is listed by item${listing.length === 1 ? "" : "s"} ${listing.slice(0, 3).join(", ")}` });
  }
  // Boards whose cover the undo itself settles: it deletes them, or writes their cover back.
  const coversSettled = new Set([...boardsGone, ...boards.filter((d) => d.before && d.after && writesAny(writes(d), "cover")).map((d) => d.before!.id)]);
  for (const id of itemsGone) {
    // Its saves, kit memberships and picks the change does not account for; boards that made it their cover (deleting
    // the item would leave that cover pointing at nothing) other than those the undo settles; items that stay (as they
    // will read once the undo is done) and still point at it; and anyone's favorite of it.
    // A kit member, pick or favorite is tagged with its row identity too (row-identity.ts): one removed and made again
    // since is a new dependent, whenever that happened (Devin's reviews of d41f8f1, warning A, and 3955844).
    const memberRows = readItemMembershipRows(store, id).filter((m) => !membershipsTouched.has(membershipRowKey(m)));
    const pickRows = readItemPickRows(store, id).filter((p) => !picksTouched.has(pickRowKey(p)));
    const which = (identity: unknown) => (identity === undefined || identity === null ? "-" : String(identity));
    const tags = [
      ...readItemSaveRows(store, id).filter((s) => !savesTouched.has(s.id)).map((s) => `save:${s.id}`),
      ...memberRows.map((m) => `member:${membershipRowKey(m)}#${which(m.identity)}`),
      ...pickRows.map((p) => `pick:${pickRowKey(p)}#${which(p.identity)}`),
      ...readCoverBoardRows(store, id).map((b) => b.id).filter((b) => !coversSettled.has(b)).map((b) => `cover:${b}`),
      ...[...itemsNaming(id)].map((u) => `item:${u}`),
      ...(store.prepare(`SELECT f.user_id, i.identity FROM favorites f LEFT JOIN agent_row_identities i ON i.workspace_id=f.workspace_id AND i.entity='favorite'
        AND i.row_key=(f.user_id || char(0) || f.item_id) WHERE f.workspace_id=:workspace AND f.item_id=? ORDER BY f.user_id`).all(id) as Row[]).map((r) => `favorite:${str(r.user_id)}#${which(r.identity)}`),
    ];
    const added = [...since("item", id, tags)], of = (kind: string) => added.filter((t) => t.startsWith(`${kind}:`)).map((t) => t.slice(kind.length + 1));
    if (of("save").length || of("member").length || of("pick").length) add({ entity: "item", id, code: "dependents_added", message: `item ${id} was saved, picked or added to a kit after this change` });
    const covers = of("cover"), users = of("item");
    if (covers.length) add({ entity: "item", id, code: "dependents_added", message: `item ${id} became the cover of board${covers.length === 1 ? "" : "s"} ${covers.slice(0, 3).join(", ")} after this change` });
    if (users.length) add({ entity: "item", id, code: "dependents_added", message: `item ${id} is used by item${users.length === 1 ? "" : "s"} ${users.slice(0, 3).join(", ")} since this change` });
    if (of("favorite").length) add({ entity: "item", id, code: "dependents_added", message: `item ${id} was made a favorite since this change` });
  }
  for (const d of items) if (d.before && d.after === null) author("item", d.before.id, d.before.createdBy);
  // An item row the undo writes is put back as its stored text, so that text must be a valid item: this one. The user
  // items it names must still be there (or have been gone already when the change committed, as missingItems says).
  for (const d of items) if (d.before && writesAny(writes(d), "json", "kind")) {
    const b = d.before, item = readItem(b.json);
    if (!item || item.id !== b.id || item.kind !== b.kind) { add({ entity: "item", id: b.id, code: "unsupported", message: `the saved copy of item ${b.id} is not a valid item, so it cannot be put back` }); continue; }
    const gone = userRefsOf(item).filter((ref) => ref !== b.id && !itemExistsAfter(ref));
    if (gone.length) add({ entity: "item", id: b.id, code: "dependency_missing", message: `item${gone.length === 1 ? "" : "s"} ${gone.slice(0, 3).join(", ")} that item ${b.id} uses ${gone.length === 1 ? "is" : "are"} gone` });
    // Its `boards` list too: a board deleted since would be listed again. One already gone at commit stays listed, and
    // one the item lists now as well is left as it is.
    const current = d.after ? readItemRow(store, b.id) : null, listedNow = new Set(current ? readItem(current.json)?.boards ?? [] : []);
    const goneBoards = item.boards.filter((id) => !listedNow.has(id) && !missingBoardsBefore.has(id) && !boardExistsAfter(id) && !boardOutsideStore(id));
    if (goneBoards.length) add({ entity: "item", id: b.id, code: "dependency_missing", message: `board${goneBoards.length === 1 ? "" : "s"} ${goneBoards.slice(0, 3).join(", ")} that item ${b.id} lists ${goneBoards.length === 1 ? "is" : "are"} gone` });
  }

  const restoredSlots = new Map<string, string>();
  for (const d of saves) {
    const s = d.before, fields = d.before ? writes(d) : null;
    if (!s || !writesAny(fields, "boardId", "itemId", "part")) continue;
    if (fields === null) author("save", s.id, s.createdBy);
    if (!boardExistsAfter(s.boardId)) add({ entity: "save", id: s.id, code: "dependency_missing", message: `board ${s.boardId} of save ${s.id} is gone` });
    if (!itemExistsAfter(s.itemId)) add({ entity: "save", id: s.id, code: "dependency_missing", message: `item ${s.itemId} of save ${s.id} is gone` });
    const slotKey = `${s.boardId}\u0000${slot(s)}`;
    if (restoredSlots.has(slotKey)) add({ entity: "save", id: s.id, code: "occupied", message: `save ${s.id} and ${restoredSlots.get(slotKey)} restore the same board slot` });
    restoredSlots.set(slotKey, s.id);
    const holder = store.prepare("SELECT id FROM saves WHERE workspace_id=:workspace AND board_id=? AND item_id=? AND ifnull(part,'')=? AND id<>?").get(s.boardId, s.itemId, s.part ?? "", s.id) as Row | undefined;
    if (holder && !savesTouched.has(str(holder.id))) add({ entity: "save", id: s.id, code: "occupied", message: `board ${s.boardId} already holds item ${s.itemId}${s.part ? ` part ${s.part}` : ""} as save ${str(holder.id)}` });
  }
  for (const m of memberships) if (m.before && m.after === null) {
    const b = m.before, id = membershipRowKey(b).replaceAll("\u0000", "/");
    author("membership", id, b.createdBy);
    if (!itemExistsAfter(b.kitId) || !itemExistsAfter(b.itemId)) add({ entity: "membership", id, code: "dependency_missing", message: `kit ${b.kitId} or member ${b.itemId} is gone` });
  }
  const pickCanvases = new Map<string, number>();
  // A canvas deleted after this change would get back a pick it never had while it was in use. One that is still under
  // the deletion it had when the change committed (`deletedCanvases`: the same stamp, and no restore since, so a
  // deletion after a restore never passes for it even with the same stamp) already held the pick, so undo puts it
  // back as it stood. A change recorded without that list counts only a deletion strictly before its `at` as earlier:
  // at the same millisecond the order is unknown, so it refuses.
  const canvasDeletedAt = store.prepare("SELECT deleted_at FROM canvases WHERE workspace_id=:workspace AND id=? AND deleted_at IS NOT NULL");
  const deletedThen = change.deletedCanvases ? new Map(change.deletedCanvases.map((c) => [c.canvasId, c])) : null;
  const canvasDeletedSince = (canvasId: string): boolean => {
    const r = canvasDeletedAt.get(canvasId) as Row | undefined;
    if (!r) return false;
    const deletedAt = str(r.deleted_at);
    if (!deletedThen) return !(change.at !== undefined && deletedAt < change.at);
    const then = deletedThen.get(canvasId);
    return !then || then.deletedAt !== deletedAt || (then.restores ?? 0) !== canvasRestores(store, canvasId);
  };
  for (const p of picks) if (p.before && p.after === null) {
    const id = pickRowKey(p.before).replaceAll("\u0000", "/");
    if (!itemExistsAfter(p.before.itemId)) add({ entity: "pick", id, code: "dependency_missing", message: `item ${p.before.itemId} of a canvas pick is gone` });
    if (canvasDeletedSince(p.before.canvasId)) add({ entity: "pick", id, code: "dependency_missing", message: `canvas ${p.before.canvasId} of a canvas pick was deleted after this change` });
    pickCanvases.set(p.before.canvasId, 0);
  }
  // A canvas holds at most PICKS_MAX picks: count what stays untouched plus every pick the undo leaves in place.
  for (const canvasId of pickCanvases.keys()) {
    const kept = (store.prepare("SELECT item_id, part FROM canvas_picks WHERE workspace_id=:workspace AND canvas_id=?").all(canvasId) as Row[])
      .filter((r) => !picksTouched.has(pickRowKey({ canvasId, itemId: str(r.item_id), part: r.part === "" || r.part == null ? null : str(r.part) }))).length;
    const total = kept + picks.filter((p) => p.before?.canvasId === canvasId).length;
    if (total > PICKS_MAX) add({ entity: "pick", id: canvasId, code: "occupied", message: `canvas ${canvasId} would hold ${total} picks; it holds at most ${PICKS_MAX}` });
  }

  return { conflicts, dependents, apply: () => applyRevert(store, change) };
}

/**
 * Authorization mirrors the forward operations: removing or recreating boards and items, or removing or recreating
 * rows another member made, is owner work in a shared workspace. Reordering another member's save is not.
 */
function authorizeRevert(store: Store, change: StoreAgentChange): void {
  if (!strictWorkspace()) return;
  const { boards, items, saves, memberships } = change.rows, actor = store.scope.userId;
  const structural = boards.some((d) => d.before === null || d.after === null) || items.length > 0;
  const others = [...saves, ...memberships].some((d) => (d.before === null || d.after === null) && (d.before ?? d.after)!.createdBy !== actor);
  if (structural || others || change.action === "merge_boards") store.assertOwner();
}

function depth(store: Store, id: string): number {
  let n = 0, cursor: string | null = id;
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor) && n < 1000) { seen.add(cursor); cursor = readBoardRow(store, cursor)?.parentId ?? null; n++; }
  return n;
}

/** Snapshot field -> column, for writing back only the fields an edit changed. */
const BOARD_COLUMNS = { slug: "slug", title: "title", description: "description", cover: "cover", parentId: "parent_id", isPrivate: "is_private", ord: "ord", createdBy: "created_by", createdAt: "created_at" };
const ITEM_COLUMNS = { kind: "kind", json: "json", createdBy: "created_by", createdAt: "created_at" };
const SAVE_COLUMNS = { boardId: "board_id", itemId: "item_id", part: "part", order: "ord", note: "note", savedAt: "saved_at", createdBy: "created_by" };
const MEMBERSHIP_COLUMNS = { role: "role", order: "ord", createdBy: "created_by" };
const PICK_COLUMNS = { role: "role", ord: "ord", createdAt: "created_at" };
const sqlValue = (v: unknown) => (typeof v === "boolean" ? (v ? 1 : 0) : (v as string | number | null));

function writeFields(store: Store, table: string, columns: Record<string, string>, fields: readonly string[], row: Content, where: string, whereArgs: readonly unknown[], stamp: string | null): void {
  const set = fields.filter((f) => f in columns);
  if (!set.length) return;
  const sql = [...set.map((f) => `${columns[f]}=?`), ...(stamp ? ["updated_at=?"] : [])].join(", ");
  const args = [...set.map((f) => sqlValue(row[f])), ...(stamp ? [stamp] : [])];
  store.prepare(`UPDATE ${table} SET ${sql} WHERE workspace_id=:workspace AND ${where}`).run(...(args as never[]), ...(whereArgs as never[]));
}

/**
 * The order an undo leaves a group in. The rows already there (`existing`, in their order now) keep that order, and
 * the restored rows (`restored`, in the order of their keys `at`) keep theirs. Each restored row goes right after the
 * last row, in the order now, that was there when the change was made (`wasThere`) and sat below it then (`then`
 * below its `at`; on equal keys the restored row goes first), or first in the group when none did. So rows added
 * since the change follow the restored rows next to them, and historical keys only choose where each restored row
 * goes among rows whose order they never change.
 */
function insertRestored<T, K>(existing: readonly T[], restored: readonly T[], wasThere: (r: T) => boolean, then: (r: T) => K, at: (r: T) => K, cmp: (a: K, b: K) => number): T[] {
  // The rows that were there, by key then: each restored row in turn has at least as many of them below it.
  const there = existing.map((r, i) => ({ i, k: then(r) })).filter((x) => wasThere(existing[x.i]!)).sort((a, b) => cmp(a.k, b.k) || a.i - b.i);
  const after = new Map<number, T[]>(); // index in `existing` (-1: the start) -> restored rows right after it
  let j = 0, last = -1;
  for (const r of restored) {
    while (j < there.length && cmp(there[j]!.k, at(r)) < 0) last = Math.max(last, there[j++]!.i);
    const list = after.get(last);
    if (list) list.push(r); else after.set(last, [r]);
  }
  const out: T[] = [...(after.get(-1) ?? [])];
  existing.forEach((r, i) => { out.push(r, ...(after.get(i) ?? [])); });
  return out;
}

/**
 * One row of an ordered group (a board's saves, a kit's members) as placeRestored sees it: its key now (for a restored
 * row, the key the undo wrote back), and for a row that was there already, `then`: its key when the change was made,
 * where an undo since moved it (keysWhenMade).
 */
interface OrderRow { id: string; key: string; restored: boolean; then?: string }

/**
 * New order keys for the rows an undo wrote back into one ordered group (re-inserted, or given an earlier key).
 * Rows the undo did not write keep their keys, so other receipts stay valid, and a restored row never shares a key
 * with one of them: on equal keys the restored row goes first.
 *
 * Rows added after the change follow the restored rows between the two rows around them that were there already, so
 * a remove-then-add never interleaves the two groups. A row was added after the change when it arrived on its board
 * or kit later (agent_row_arrivals, numbered like the change), whatever its save time or key (see arrivedAfter).
 *
 * Restored rows keep their order among themselves. Only the restored rows that sit on or past a neighbour's key are
 * re-keyed. Returns only the keys that change; a run that cannot be re-keyed (no room between equal keys, or legacy
 * keys fractional-indexing cannot read) keeps its keys.
 *
 * The rows already in the group keep their order (insertRestored): a person may have reordered them since. Each
 * restored row goes after the last of them that sat below its key when the change was made (`then`: an earlier undo
 * may have re-keyed it since, as in two undos in a row).
 */
function placeRestored(rows: readonly OrderRow[], isNewer: (r: OrderRow) => boolean): Map<string, string> {
  const byKey = (a: string, b: string) => (a !== b ? (a < b ? -1 : 1) : 0);
  const asNow = (a: OrderRow, b: OrderRow) => byKey(a.key, b.key) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const out = insertRestored(rows.filter((r) => !r.restored).sort(asNow), rows.filter((r) => r.restored).sort(asNow), (r) => !isNewer(r), (r) => r.then ?? r.key, (r) => r.key, byKey);
  const keys = new Map<string, string>();
  const rekey = (run: OrderRow[], lo: string | null, hi: string | null) => {
    if (!run.length || (lo !== null && hi !== null && lo >= hi)) return;
    try { generateNKeysBetween(lo, hi, run.length).forEach((k, n) => keys.set(run[n]!.id, k)); } catch { /* keys fractional-indexing cannot read: keep them */ }
  };
  for (let i = 0; i < out.length;) {
    if (!out[i]!.restored) { i++; continue; }
    let j = i;
    while (j < out.length && out[j]!.restored) j++;
    const run = out.slice(i, j), lo = i > 0 ? out[i - 1]!.key : null, hi = j < out.length ? out[j]!.key : null;
    // Rows on or below the key before the run, and rows on or above the key after it, move; the rest keep theirs.
    const ok = run.filter((r) => (lo === null || r.key > lo) && (hi === null || r.key < hi));
    const first = ok.length ? run.indexOf(ok[0]!) : run.length, last = ok.length ? run.indexOf(ok[ok.length - 1]!) : -1;
    if (!ok.length) rekey(run, lo, hi);
    else { rekey(run.slice(0, first), lo, ok[0]!.key); rekey(run.slice(last + 1), ok[ok.length - 1]!.key, hi); }
    i = j;
  }
  return keys;
}

/** Records that an undo moved a row off the key it wrote back (agent_undo_key_moves), numbered once per undo. */
type RecordMove = (entity: OrderEntity, rowKey: string, from: string, to: string) => void;
function keyMoveRecorder(store: Store): RecordMove {
  let seq: number | undefined;
  const ins = store.prepare("INSERT INTO agent_undo_key_moves (workspace_id, entity, row_key, seq, to_key, from_key) VALUES (:workspace, ?,?,?,?,?)");
  return (entity, rowKey, from, to) => { seq ??= nextChangeSeq(store); ins.run(entity, rowKey, seq, to, from); };
}

/**
 * Where rows that were there already when `change` was made sat then, as far as undos made since moved them: each
 * row's key now, read back through the key moves (agent_undo_key_moves) numbered after the change, newest first, each
 * off the key the next newer one started from. A move whose key the row had already left (a reorder since) ends the
 * walk, as in planRevert's asRekeyed. The rows arrived before the change, so every move followed is their own, not an
 * earlier row's on the same key. Returns row key -> that key, for the rows where it differs.
 */
function keysWhenMade(store: Store, entity: OrderEntity, change: StoreAgentChange, rows: readonly { rowKey: string; key: string }[]): Map<string, string> {
  const out = new Map<string, string>();
  if (change.seq === undefined || !rows.length) return out;
  const moves = store.prepare("SELECT row_key, seq, from_key, to_key FROM agent_undo_key_moves WHERE workspace_id=:workspace AND entity=? AND row_key IN (SELECT value FROM json_each(?)) AND seq>? ORDER BY row_key, seq DESC")
    .all(entity, JSON.stringify(rows.map((r) => r.rowKey)), change.seq) as Row[];
  const byRow = new Map<string, Row[]>();
  for (const m of moves) { const k = str(m.row_key), list = byRow.get(k); if (list) list.push(m); else byRow.set(k, [m]); }
  for (const r of rows) {
    let key = r.key;
    for (const m of (byRow.get(r.rowKey) ?? []).slice(0, REKEY_CHAIN_MAX)) {
      if (str(m.to_key) !== key) break;
      key = str(m.from_key);
    }
    if (key !== r.key) out.set(r.rowKey, key);
  }
  return out;
}

/**
 * Whether a row arrived on its board or kit after the change: its arrival (agent_row_arrivals) is numbered at or past
 * the change's `seq`. A row with no arrival record (stored before arrivals were kept), or a change without a number,
 * falls back to `fallback`.
 */
const arrivedAfter = (change: StoreAgentChange, arrival: unknown, fallback: () => boolean): boolean =>
  change.seq !== undefined && arrival !== null && arrival !== undefined ? Number(arrival) >= change.seq : fallback();

/** Places the saves an undo wrote back on each board they landed on (placeRestored). Without arrivals, a save saved after `at` is newer. */
function placeRestoredSaves(store: Store, restored: ReadonlyMap<string, string>, change: StoreAgentChange, recordMove: RecordMove): void {
  const setOrder = store.prepare("UPDATE saves SET ord=? WHERE workspace_id=:workspace AND id=?"), at = change.at;
  for (const boardId of new Set(restored.values())) {
    const rows = (store.prepare(`SELECT s.id, s.ord, s.saved_at, a.after_seq FROM saves s LEFT JOIN agent_row_arrivals a
      ON a.workspace_id=s.workspace_id AND a.entity='save' AND a.row_key=s.id WHERE s.workspace_id=:workspace AND s.board_id=?`).all(boardId) as Row[])
      .map((r) => ({ id: str(r.id), key: str(r.ord), restored: restored.has(str(r.id)), then: undefined as string | undefined, newer: arrivedAfter(change, r.after_seq, () => at !== undefined && r.saved_at != null && str(r.saved_at) > at) }));
    const then = keysWhenMade(store, "save", change, rows.filter((r) => !r.restored && !r.newer).map((r) => ({ rowKey: r.id, key: r.key })));
    for (const r of rows) r.then = then.get(r.id);
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const [id, key] of placeRestored(rows, (r) => byId.get(r.id)!.newer)) { setOrder.run(key, id); recordMove("save", id, byId.get(id)!.key, key); }
  }
}

/**
 * Places the kit members an undo wrote back in each kit (placeRestored). Without arrivals, a member holding a
 * restored member's key is newer: members are only ever appended, so it took that key after the change.
 */
function placeRestoredMembers(store: Store, restored: ReadonlyMap<string, string>, change: StoreAgentChange, recordMove: RecordMove): void {
  const setOrder = store.prepare("UPDATE memberships SET ord=? WHERE workspace_id=:workspace AND kit_id=? AND item_id=? AND ifnull(part,'')=?");
  const id = (itemId: string, part: string) => `${itemId}\u0000${part}`;
  for (const kitId of new Set(restored.values())) {
    const rows = (store.prepare(`SELECT m.item_id, ifnull(m.part,'') AS part, m.ord, a.after_seq FROM memberships m LEFT JOIN agent_row_arrivals a
      ON a.workspace_id=m.workspace_id AND a.entity='membership' AND a.row_key=(m.kit_id || char(0) || m.item_id || char(0) || ifnull(m.part,''))
      WHERE m.workspace_id=:workspace AND m.kit_id=?`).all(kitId) as Row[])
      .map((r) => ({ id: id(str(r.item_id), str(r.part)), key: str(r.ord), restored: restored.has(`${kitId}\u0000${id(str(r.item_id), str(r.part))}`), itemId: str(r.item_id), part: str(r.part), arrival: r.after_seq, then: undefined as string | undefined }));
    const byId = new Map(rows.map((r) => [r.id, r])), restoredKeys = new Set(rows.filter((r) => r.restored).map((r) => r.key));
    const isNewer = (r: OrderRow) => arrivedAfter(change, byId.get(r.id)!.arrival, () => restoredKeys.has(r.key));
    const there = rows.filter((r) => !r.restored && !isNewer(r)).map((r) => ({ rowKey: `${kitId}\u0000${r.id}`, key: r.key }));
    const then = keysWhenMade(store, "membership", change, there);
    for (const r of rows) r.then = then.get(`${kitId}\u0000${r.id}`);
    for (const [rowId, key] of placeRestored(rows, isNewer)) {
      const r = byId.get(rowId)!;
      setOrder.run(key, kitId, r.itemId, r.part);
      recordMove("membership", `${kitId}\u0000${rowId}`, r.key, key);
    }
  }
}

/**
 * Places the picks an undo wrote back on each canvas (re-inserted, or given an earlier `ord`). They go back to their
 * recorded `ord`s among the picks already there, which keep their order (insertRestored, as placeRestored does for
 * saves): each goes after the last pick that sat below it when the change was made (an earlier undo may have
 * renumbered it: keysWhenMade), and picks that arrived on the canvas since the change (agent_row_arrivals; without
 * one, a pick created after `at`) follow the restored picks instead of falling between them.
 * Pick order is a plain integer with ties broken by creation time (and past that by nothing the store fixes). Placement
 * compares `ord`s alone, so unless every pick in that order has an `ord` above the one before it, the canvas is
 * numbered in it: an undo never leaves two picks on one `ord`. `dense` (an undo) numbers the whole canvas 0..n-1, as
 * PickStore.reorder does; `least` (a put-back) moves a pick only when the one before it now sits on its `ord` or past
 * it, and then to one past that, so the picks before the first tie keep theirs. Otherwise no other pick is written.
 * Each pick renumbered is recorded as a key move, so a change that recorded its `ord` before still reads it
 * (planRevert's asRekeyed).
 */
function placeRestoredPicks(store: Store, restored: ReadonlyMap<string, string>, change: StoreAgentChange, recordMove: RecordMove, numbering: "dense" | "least" = "dense"): void {
  const at = change.at, setOrd = store.prepare("UPDATE canvas_picks SET ord=? WHERE workspace_id=:workspace AND canvas_id=? AND item_id=? AND part=?");
  for (const canvasId of new Set(restored.values())) {
    // In the canvas's listing order (PickStore.list's ORDER BY), kept as `rank`: placement and listing never disagree.
    const rows = (store.prepare(`SELECT p.item_id, p.part, p.ord, p.created_at, a.after_seq FROM canvas_picks p LEFT JOIN agent_row_arrivals a
      ON a.workspace_id=p.workspace_id AND a.entity='pick' AND a.row_key=(p.canvas_id || char(0) || p.item_id || char(0) || p.part)
      WHERE p.workspace_id=:workspace AND p.canvas_id=? ORDER BY p.ord, p.created_at, p.item_id, p.part`).all(canvasId) as Row[]).map((r, rank) => {
      const id = `${canvasId}\u0000${str(r.item_id)}\u0000${str(r.part)}`, createdAt = str(r.created_at);
      return { id, itemId: str(r.item_id), part: str(r.part), ord: Number(r.ord), then: Number(r.ord), createdAt, rank, restored: restored.has(id), newer: arrivedAfter(change, r.after_seq, () => at !== undefined && createdAt > at) };
    });
    type P = (typeof rows)[number];
    // Picks that were there already, where they sat when the change was made (an earlier undo may have renumbered them).
    const then = keysWhenMade(store, "pick", change, rows.filter((r) => !r.restored && !r.newer).map((r) => ({ rowKey: r.id, key: String(r.ord) })));
    for (const r of rows) if (then.has(r.id)) r.then = Number(then.get(r.id));
    const byListing = (a: P, b: P) => a.rank - b.rank;
    // The picks already there keep their order; each restored pick goes after the last one below it when the change was made.
    const out = insertRestored(rows.filter((r) => !r.restored).sort(byListing), rows.filter((r) => r.restored).sort(byListing), (r) => !r.newer, (r) => r.then, (r) => r.ord, (a, b) => a - b);
    // No two picks may share an `ord` once an undo is done: placement compares `ord`s alone, so a tie left for later
    // (listed by creation time) would be read the wrong way round by the next undo (Devin's review of ae34573).
    if (out.every((r, i) => i === 0 || out[i - 1]!.ord < r.ord)) continue;
    let prev = numbering === "dense" ? -1 : -Infinity;
    for (const r of out) {
      const next = numbering === "dense" ? prev + 1 : Math.max(r.ord, prev + 1);
      if (next !== r.ord) { setOrd.run(next, canvasId, r.itemId, r.part); recordMove("pick", r.id, String(r.ord), String(next)); }
      prev = next;
    }
  }
}

/**
 * Parts a canvas's picks where two of them share an `ord`: in its listing order (PickStore.list), each pick is bumped
 * to one past the pick before it when it would otherwise sit on it or before it; each pick that moves is recorded, as
 * an undo's renumbering is.
 */
function numberPicks(store: Store, canvasId: string, recordMove: () => RecordMove): void {
  store.ensureAgentFirstTables();
  const rows = (store.prepare("SELECT item_id, part, ord FROM canvas_picks WHERE workspace_id=:workspace AND canvas_id=? ORDER BY ord, created_at, item_id, part").all(canvasId) as Row[])
    .map((r) => ({ itemId: str(r.item_id), part: str(r.part), ord: Number(r.ord), key: `${canvasId}\u0000${str(r.item_id)}\u0000${str(r.part)}` }));
  if (rows.every((r, i) => i === 0 || rows[i - 1]!.ord < r.ord)) return;
  // Bump only as far as a tie needs: a pick keeps its `ord` unless the one before it now sits on it or past it, so
  // a gap is left alone and no pick the tie did not reach moves (a later change's check still reads its picks).
  const setOrd = store.prepare("UPDATE canvas_picks SET ord=? WHERE workspace_id=:workspace AND canvas_id=? AND item_id=? AND part=?");
  let prev = -Infinity;
  for (const r of rows) {
    const next = Math.max(r.ord, prev + 1);
    if (next !== r.ord) { setOrd.run(next, canvasId, r.itemId, r.part); recordMove()("pick", r.key, String(r.ord), String(next)); }
    prev = next;
  }
}

/**
 * Before an agent change writes or removes picks on these canvases: one where two picks share an `ord` (older data)
 * has the picks from each tie on bumped up just enough to part them, in its listing order, each move recorded as an
 * undo's renumbering is, so the change never records a tie (its undo could only break one by guessing) and every
 * earlier change still reads its picks.
 */
function untiePicks(store: Store, canvasIds: Iterable<string>): void {
  let recorder: RecordMove | undefined;
  for (const canvasId of new Set(canvasIds)) numberPicks(store, canvasId, () => (recorder ??= keyMoveRecorder(store)));
}

/** Gives the kit members and picks an undo put back the arrival records they had when the change began (its `arrivals`). */
function restoreArrivals(store: Store, change: StoreAgentChange, entity: "membership" | "pick"): void {
  const set = store.prepare("INSERT INTO agent_row_arrivals (workspace_id, entity, row_key, after_seq) VALUES (:workspace, ?, ?, ?) ON CONFLICT(workspace_id, entity, row_key) DO UPDATE SET after_seq=excluded.after_seq");
  const drop = store.prepare("DELETE FROM agent_row_arrivals WHERE workspace_id=:workspace AND entity=? AND row_key=?");
  for (const a of change.arrivals ?? []) {
    if (a.entity !== entity) continue;
    const key = a.entity === "pick" ? pickRowKey(a) : membershipRowKey(a);
    if (a.afterSeq === null) drop.run(entity, key); else set.run(entity, key, a.afterSeq);
  }
}

/**
 * The identities of the kit members or picks one revert writes back: a row it writes back gets the identity the change
 * recorded with it, so it is that row again; a row put back from a record without one (older data) is a new row.
 */
class RowIdentities {
  readonly #given = new Map<string, string>();
  readonly #fresh: string[] = [];
  constructor(readonly store: Store, readonly entity: "membership" | "pick") {}
  wrote(rowKey: string, identity: string | undefined, inserted: boolean): void {
    if (identity !== undefined) this.#given.set(rowKey, identity);
    else if (inserted) this.#fresh.push(rowKey);
  }
  write(): void { setIdentities(this.store, this.entity, this.#given); newIdentities(this.store, this.entity, this.#fresh); }
}

function applyRevert(store: Store, change: StoreAgentChange): UndoCounts {
  const { boards, items, saves, memberships, picks, chromes } = change.rows, now = nowIso();
  // A put-back (revertAgentChangeWithPutBack) writes its rows back exactly and then gives them back their order history.
  const exact = change.orderHistory !== undefined;
  // 0. Toolbar chrome rows stand alone: put back the exact row it removed, the earlier config of one it edited
  // (stamped now, as any edit is), or remove the one it made.
  const delChrome = store.prepare("DELETE FROM chrome_configs WHERE workspace_id=:workspace AND scope_key=?");
  const putChrome = store.prepare("INSERT INTO chrome_configs (workspace_id, scope_key, config_json, updated_at) VALUES (:workspace, ?, ?, ?) ON CONFLICT(workspace_id, scope_key) DO UPDATE SET config_json=excluded.config_json, updated_at=excluded.updated_at");
  for (const d of chromes) {
    // An edit that changed nothing but its stamps (recorded before setChromeWithChange dropped those) has nothing to undo.
    if (d.before && d.after) { if (editedFields(d, chromeContent)!.length) putChrome.run(d.before.scopeKey, restampChrome(d.before.configJson, now), now); }
    else if (d.before) putChrome.run(d.before.scopeKey, d.before.configJson, d.before.updatedAt);
    else delChrome.run(d.after!.scopeKey);
  }
  // 1. Rows with no dependents first: saves, memberships, picks the change made.
  const delSave = store.prepare("DELETE FROM saves WHERE workspace_id=:workspace AND id=?");
  for (const d of saves) if (d.after && !d.before) delSave.run(d.after.id);
  const delMember = store.prepare("DELETE FROM memberships WHERE workspace_id=:workspace AND kit_id=? AND item_id=? AND ifnull(part,'')=?");
  for (const d of memberships) if (d.after && !d.before) delMember.run(d.after.kitId, d.after.itemId, d.after.part ?? "");
  const delPick = store.prepare("DELETE FROM canvas_picks WHERE workspace_id=:workspace AND canvas_id=? AND item_id=? AND part=?");
  for (const d of picks) if (d.after && !d.before) delPick.run(d.after.canvasId, d.after.itemId, d.after.part ?? "");
  // 2. Items and boards the change made.
  const delItem = store.prepare("DELETE FROM items WHERE workspace_id=:workspace AND id=?");
  for (const d of items) if (d.before === null) delItem.run(d.after!.id);
  const goneBoards = boards.filter((d) => d.before === null).map((d) => d.after!.id).sort((a, b) => depth(store, b) - depth(store, a));
  const delBoard = store.prepare("DELETE FROM boards WHERE workspace_id=:workspace AND id=?");
  for (const id of goneBoards) delBoard.run(id);
  // 3. Boards it removed back as their exact rows. A parent that is coming back too is linked once every board is in,
  // so the order of the rows (or a parent cycle in older data) never trips the parent foreign key.
  const back = boards.filter((d) => d.before !== null && d.after === null).map((d) => d.before!), backIds = new Set(back.map((b) => b.id));
  const insBoard = store.prepare("INSERT INTO boards (workspace_id, created_by, id, slug, title, description, cover, parent_id, is_private, created_at, updated_at, ord) VALUES (:workspace, ?,?,?,?,?,?,?,?,?,?,?)");
  for (const b of back) insBoard.run(b.createdBy, b.id, b.slug, b.title, b.description, b.cover, b.parentId && backIds.has(b.parentId) ? null : b.parentId, b.isPrivate ? 1 : 0, b.createdAt, b.updatedAt, b.ord);
  const linkBoard = store.prepare("UPDATE boards SET parent_id=? WHERE workspace_id=:workspace AND id=?");
  for (const b of back) if (b.parentId && backIds.has(b.parentId)) linkBoard.run(b.parentId, b.id);
  for (const d of boards) if (d.before && d.after) writeFields(store, "boards", BOARD_COLUMNS, editedFields(d, withoutStamp)!, d.before, "id=?", [d.before.id], now);
  // 4. Items back, then the rows that point at them.
  const insItem = store.prepare("INSERT INTO items (workspace_id, created_by, id, kind, json, created_at, updated_at) VALUES (:workspace, ?,?,?,?,?,?)");
  for (const d of items) if (d.before) {
    const i = d.before;
    if (d.after) writeFields(store, "items", ITEM_COLUMNS, editedFields(d, withoutStamp)!, i, "id=?", [i.id], now);
    else insItem.run(i.createdBy, i.id, i.kind, i.json, i.createdAt, i.updatedAt);
  }
  const insSave = store.prepare("INSERT INTO saves (workspace_id, created_by, id, board_id, item_id, part, ord, note, saved_at) VALUES (:workspace, ?,?,?,?,?,?,?,?)");
  // Saves put back on a board, or given back an earlier key there: save id -> board id, for placeRestoredSaves.
  const placedSaves = new Map<string, string>();
  for (const d of saves) if (d.before) {
    const s = d.before;
    // An edited save gets back exactly the fields the change edited (a reorder: its order key, ties included).
    if (d.after) {
      const fields = editedFields(d, withoutStamp)!;
      writeFields(store, "saves", SAVE_COLUMNS, fields, s, "id=?", [s.id], null);
      if (fields.includes("order") || fields.includes("boardId")) placedSaves.set(s.id, s.boardId);
    } else { insSave.run(s.createdBy, s.id, s.boardId, s.itemId, s.part, s.order, s.note, s.savedAt); placedSaves.set(s.id, s.boardId); }
  }
  // Moves later undos recorded for these rows lead off keys the undo has just replaced; the placement records its own.
  const recordMove = keyMoveRecorder(store);
  if (!exact) {
    forgetMovesSince(store, "save", [...placedSaves.keys()], change.seq);
    placeRestoredSaves(store, placedSaves, change, recordMove);
  }
  const insMember = store.prepare("INSERT INTO memberships (workspace_id, created_by, kit_id, item_id, part, role, ord) VALUES (:workspace, ?,?,?,?,?,?)");
  const placedMembers = new Map<string, string>(), members = new RowIdentities(store, "membership");
  for (const d of memberships) if (d.before) {
    const m = d.before, fields = d.after ? editedFields(d, withoutStamp)! : null;
    if (fields) writeFields(store, "memberships", MEMBERSHIP_COLUMNS, fields, m, "kit_id=? AND item_id=? AND ifnull(part,'')=?", [m.kitId, m.itemId, m.part ?? ""], null);
    else insMember.run(m.createdBy, m.kitId, m.itemId, m.part, m.role, m.order);
    members.wrote(membershipRowKey(m), m.identity, !fields);
    if (!fields || fields.includes("order")) placedMembers.set(membershipRowKey(m), m.kitId);
  }
  members.write();
  // The kit members and picks it puts back get the arrival records they had (a change's `arrivals`: when it began; a
  // put-back's: right before its undo), so they do not read as newer than the rows around them.
  restoreArrivals(store, change, "membership");
  if (!exact) {
    forgetMovesSince(store, "membership", [...placedMembers.keys()], change.seq);
    placeRestoredMembers(store, placedMembers, change, recordMove);
  }
  const insPick = store.prepare("INSERT INTO canvas_picks (workspace_id, canvas_id, item_id, part, role, ord, created_at) VALUES (:workspace, ?,?,?,?,?,?)");
  // Picks put back on a canvas, or given back an earlier `ord` there: pick row key -> canvas id, for placeRestoredPicks.
  const placedPicks = new Map<string, string>(), pickIds = new RowIdentities(store, "pick");
  for (const d of picks) if (d.before) {
    const p = d.before, fields = d.after ? editedFields(d, withoutStamp)! : null;
    if (fields) writeFields(store, "canvas_picks", PICK_COLUMNS, fields, p, "canvas_id=? AND item_id=? AND part=?", [p.canvasId, p.itemId, p.part ?? ""], null);
    else insPick.run(p.canvasId, p.itemId, p.part ?? "", p.role, p.ord, p.createdAt);
    pickIds.wrote(pickRowKey(p), p.identity, !fields);
    if (!fields || fields.includes("ord")) placedPicks.set(pickRowKey(p), p.canvasId);
  }
  pickIds.write();
  restoreArrivals(store, change, "pick");
  if (!exact) {
    forgetMovesSince(store, "pick", [...placedPicks.keys()], change.seq);
    placeRestoredPicks(store, placedPicks, change, recordMove);
  } else {
    // Moves numbered after the put-back led off keys it has just written back, as for an undo; a row it lists but
    // does not write keeps them (planRevert checked its history up to `seq` only).
    forgetMovesSince(store, "save", [...placedSaves.keys()], change.seq);
    forgetMovesSince(store, "membership", [...placedMembers.keys()], change.seq);
    forgetMovesSince(store, "pick", [...placedPicks.keys()], change.seq);
    restoreOrderHistory(store, change.orderHistory!, change.seq);
    // Then the rows it wrote back are placed as an undo places restored rows, as of the put-back (its `seq`): rows
    // there then keep their order around them and rows that arrived since follow them, so a chain of put-backs keeps
    // the order the person left (Devin's review of 3955844, blocker 1), and no tie is left.
    placeRestoredSaves(store, placedSaves, change, recordMove);
    placeRestoredMembers(store, placedMembers, change, recordMove);
    placeRestoredPicks(store, placedPicks, change, recordMove, "least");
  }
  // A merge undo leaves the target board touched now, like any other save change.
  if (change.merge && readBoardRow(store, change.merge.targetId)) store.prepare("UPDATE boards SET updated_at=? WHERE workspace_id=:workspace AND id=?").run(now, change.merge.targetId);
  return { boards: boards.length, items: items.length, saves: saves.length, memberships: memberships.length, picks: picks.length, nodes: 0, chromes: chromes.length };
}

/** The earlier toolbar config with its embedded `updatedAt` (if it has one) set to now. */
function restampChrome(configJson: string, now: string): string {
  try {
    const parsed = JSON.parse(configJson) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "updatedAt" in parsed) return JSON.stringify({ ...parsed, updatedAt: now });
  } catch { /* stored text that is not JSON: put it back verbatim */ }
  return configJson;
}

/** Conflicts that would stop `revertAgentChange` right now (empty when it would succeed). Writes nothing. */
export function checkAgentChangeRevert(store: Store, change: StoreAgentChange): UndoConflict[] {
  return planRevert(store, StoreAgentChangeSchema.parse(change)).conflicts;
}

/**
 * Restores the exact `before` rows of a store change in one transaction (nested inside the caller's, if any).
 * Throws UndoConflictError, writing nothing, when any touched row differs from `after` or a restore would collide;
 * throws StoreAccessError when the actor may not make the inverse writes.
 */
/** Two row snapshots compared whole (every column, order keys and stamps included), key order aside. */
const sameSnapshot = (a: unknown, b: unknown): boolean => {
  const canonical = (v: unknown) => JSON.stringify(v ?? null, (_k, x: unknown) =>
    (x !== null && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, (x as Record<string, unknown>)[k]])) : x));
  return canonical(a) === canonical(b);
};

/**
 * revertAgentChange, plus the change whose revert puts back exactly what this revert wrote (`putBack`), for a caller
 * that must be able to compensate when the rest of its undo fails. Both are read in one transaction: each row from the
 * row right after the revert (`after`) back to the row right before it (`before`), for every row the revert can write:
 * the rows the change names, every pick on the canvases it has picks on (an undo may renumber picks it does not put
 * back: placeRestoredPicks), and the board a merge undo touches. Rows the revert left as they were are left out.
 *
 * `putBack.orderHistory` holds, for each save, kit member and pick whose order history (order-history.ts) the revert
 * changed, that history as it was right before the revert. Its presence makes revertAgentChange write the put-back's
 * rows back as recorded, identities included, and restore those histories, so the undo history of earlier changes
 * survives the compensation. `missingItems`, `missingBoards` and `deletedCanvases` are read for the put-back's own
 * rows right after the revert, as a forward change reads them right after its write, and so is `knownDependents`:
 * what depends on each item and board the put-back would delete right after the revert (kit members, picks and
 * favorites by row identity), so only dependents added after it refuse the put-back. `putBack.arrivals` holds the
 * arrival record each kit member and pick it would put back had right before the revert. Each `orderHistory` entry
 * also holds the row's history right after the revert (`after`), and `putBack.seq` is taken right after it: reverting
 * the put-back refuses when a row's history up to that number changed since, keeps later moves of rows it does not
 * write, reads rows later undos or put-backs re-keyed as the rows it recorded, and places the rows it writes back as
 * an undo of a change made at that number would (rows that arrived since follow them; applyRevert). Every kit member
 * and pick the revert can write gets an identity first (older rows have none), so the put-back records each one.
 * `putBack` has no `at` or `mediaHoldId`. Revert skips edits of stamps alone, so the merge target's `updated_at` stays
 * as this revert set it. Throws as revertAgentChange does, writing nothing.
 */
export function revertAgentChangeWithPutBack(store: Store, rawChange: StoreAgentChange): { counts: UndoCounts; putBack: StoreAgentChange } {
  const change = StoreAgentChangeSchema.parse(rawChange);
  return store.transaction(() => {
    store.ensureAgentFirstTables();
    const target = change.merge?.targetId ?? null, targetNamed = change.rows.boards.some((d) => (d.after ?? d.before)!.id === target);
    // Rows whose order history the revert can change: the saves, kit members and picks it names, every pick on
    // their canvases (renumbered by placeRestoredPicks), and, for a put-back, the rows whose history it gives back
    // (one that gives back history alone names no row: Devin's review of d41f8f1, warning C).
    const listed = (entity: OrderEntity) => (change.orderHistory ?? []).filter((e) => e.entity === entity).map((e) => e.rowKey);
    const historyKeys = (canvasPicks: readonly PickRowSnapshot[]): Record<OrderEntity, string[]> => ({
      save: [...change.rows.saves.map((d) => saveRowKey((d.after ?? d.before)!)), ...listed("save")],
      membership: [...change.rows.memberships.map((d) => membershipRowKey((d.after ?? d.before)!)), ...listed("membership")],
      pick: [...change.rows.picks.map((d) => pickRowKey((d.after ?? d.before)!)), ...canvasPicks.map(pickRowKey), ...listed("pick")],
    });
    const read = () => ({ rows: readChangeRows(store, change), target: target && !targetNamed ? readBoardRow(store, target) : null });
    // Every kit member and pick the revert can write has an identity before it is read, so the put-back records each one.
    ensureRowIdentities(store, "membership", change.rows.memberships.map((d) => membershipRowKey((d.after ?? d.before)!)));
    ensureCanvasPickIdentities(store, change.rows.picks.map((d) => (d.after ?? d.before)!.canvasId));
    const before = read(), keys = historyKeys(before.rows.canvasPicks), entities = Object.keys(keys) as OrderEntity[];
    const historyBefore = new Map(entities.map((e) => [e, readOrderHistory(store, e, keys[e])]));
    const counts = revertAgentChange(store, change), after = read();
    const pair = <T>(b: T | null | undefined, a: T | null | undefined) => ({ before: b ?? null, after: a ?? null });
    const rows = Object.fromEntries((Object.keys(change.rows) as (keyof RowDiffSet)[]).map((k) => [
      k, (change.rows[k] as readonly unknown[]).map((_, i) => pair(before.rows[k][i], after.rows[k][i])),
    ])) as unknown as Record<keyof RowDiffSet, { before: unknown; after: unknown }[]>;
    const named = new Set(change.rows.picks.map((d) => pickRowKey((d.after ?? d.before)!)));
    const others = (picks: readonly PickRowSnapshot[]) => new Map(picks.filter((p) => !named.has(pickRowKey(p))).map((p) => [pickRowKey(p), p]));
    const was = others(before.rows.canvasPicks), now = others(after.rows.canvasPicks);
    for (const k of new Set([...was.keys(), ...now.keys()])) rows.picks.push(pair(was.get(k), now.get(k)));
    if (before.target || after.target) rows.boards.push(pair(before.target, after.target));
    const changed = Object.fromEntries(Object.entries(rows).map(([k, ds]) => [k, ds.filter((d) => !sameSnapshot(d.before, d.after))])) as unknown as RowDiffSet;
    // Every row key read before (picks added by the revert have no history before it: none, and none to keep), with
    // its history right after the revert too, which reverting the put-back checks the row still has.
    const orderHistory = entities.flatMap((entity) => {
      const was = historyBefore.get(entity)!, now = readOrderHistory(store, entity, [...was.keys()]);
      return [...was].filter(([k, h]) => !sameSnapshot(h, now.get(k))).map(([rowKey, h]: [string, RowOrderHistory]) => ({ entity, rowKey, ...h, after: now.get(rowKey)! }));
    });
    const missing = missingItemsOf(store, changed), missingBoards = missingBoardsOf(store, changed), deletedCanvases = deletedCanvasesOf(store, changed);
    // The kit members and picks the put-back would write back whole (the revert removed them), with the arrival record
    // each had right before the revert (a record outlives its row): the put-back gives it back, so a row added and
    // removed on the key since does not leave them reading as newer than the rows around them.
    const arrivals: RowArrival[] = [
      ...changed.memberships.filter((d) => d.before && !d.after).map((d) => d.before!).map((m) => ({ entity: "membership" as const, kitId: m.kitId, itemId: m.itemId, part: m.part, afterSeq: historyBefore.get("membership")!.get(membershipRowKey(m))?.arrival ?? null })),
      ...changed.picks.filter((d) => d.before && !d.after).map((d) => d.before!).map((p) => ({ entity: "pick" as const, canvasId: p.canvasId, itemId: p.itemId, part: p.part, afterSeq: historyBefore.get("pick")!.get(pickRowKey(p))?.arrival ?? null })),
    ];
    // Numbered after every move the revert recorded: moves after it (a later undo's, an earlier put-back's) are read
    // as re-keying the rows it recorded, and rows that arrive later follow the rows it writes back.
    const putBack = StoreAgentChangeSchema.parse({
      v: change.v, kind: change.kind, action: change.action, rows: changed, ...(change.merge ? { merge: change.merge } : {}),
      ...(missing.length ? { missingItems: missing } : {}), ...(missingBoards.length ? { missingBoards } : {}),
      seq: nextChangeSeq(store), ...(deletedCanvases ? { deletedCanvases } : {}), ...(arrivals.length ? { arrivals } : {}), orderHistory,
    });
    // What already depends on the items and boards the put-back would delete (a favorite kept through the change, an
    // item still listing a board it deleted): only dependents added after now refuse it. Each kit member, pick and
    // favorite of those items is recorded by identity, so it gets one first.
    ensureItemRowIdentities(store, changed.items.filter((d) => d.before === null).map((d) => d.after!.id));
    const knownDependents = planRevert(store, putBack).dependents;
    return { counts, putBack: knownDependents.length ? StoreAgentChangeSchema.parse({ ...putBack, knownDependents }) : putBack };
  });
}

export function revertAgentChange(store: Store, rawChange: StoreAgentChange): UndoCounts {
  const change = StoreAgentChangeSchema.parse(rawChange);
  if (!(STORE_CHANGE_ACTIONS as readonly string[]).includes(change.action)) throw new UndoConflictError([{ entity: "change", id: change.action, code: "unsupported", message: `cannot undo ${change.action}` }]);
  return store.transaction(() => {
    authorizeRevert(store, change);
    const plan = planRevert(store, change);
    if (plan.conflicts.length) throw new UndoConflictError(plan.conflicts);
    return plan.apply();
  });
}
