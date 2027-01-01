import { createHash } from "node:crypto";
import { generateNKeysBetween } from "fractional-indexing";
import {
  AGENT_CHANGE_ROWS_MAX, CanvasChromeConfigSchema, MADE_BOARD_ID, PICKS_MAX, STORE_CHANGE_ACTIONS, StashItemSchema, StoreAgentChangeSchema, boardRowKey, chromeRowKey, emptyRowDiffSet, itemRowKey,
  membershipRowKey, pickRowKey, saveRowKey,
  type BoardRowSnapshot, type CanvasChromeConfig, type ChromeRowSnapshot, type DeletedCanvas, type ItemRowSnapshot, type KnownDependents, type MembershipRowSnapshot, type MergeBoardsInput, type MergeCopy, type MergeDuplicate,
  type MergeImpact, type PickRowSnapshot, type RowDiff, type RowDiffSet, type RowEntity, type Save, type SaveBoard, type SaveRowSnapshot, type StashItem,
  type StoreAgentChange, type StoreChangeAction, type UndoConflict, type UndoCounts, type Board, type DuplicateBoardInput, type DuplicateImpact, type PickRecord,
} from "@stash/schema";
import { MergeBoardsInputSchema } from "@stash/schema";
import { copyOrMoveSaves, deleteSavedItems, removeBoardSaves } from "./batch-saves";
import { ChromeStore } from "./chrome-store";
import { duplicateBoard, mergeBoards } from "./board-tools";
import { PickStore, type AddPickInput } from "./picks-store";
import { hasItemInsightsSchema, insightRef, resetInsight } from "./item-insights";
import { getLibrary } from "./library";
import {
  INSTANCE_ENTITIES, ensureInstances, instanceOf, logPlacements, quietly, readLastPlaces, readStatesAt, setInstances, withInstances, type Instance, type InstanceEntity, type PlacedEntity,
} from "./row-instances";
import { keepItem } from "./drafts";
import { StoreAccessError, itemRefs, type Store } from "./store";
import { holdMedia, uploadPathsOfChange } from "./uploads";
import { nowIso, strictWorkspace } from "./util";

/**
 * Exact snapshots, change capture and conflict-checked undo for user-store rows.
 *
 * Each `*WithChange` function runs its existing forward operation inside one transaction and returns, from inside
 * that transaction, a v2 `StoreAgentChange`: the exact before/after rows it touched, each with its row identity and,
 * for ordered rows, the order change that placed it (row-instances.ts). `revertAgentChange` restores `before` in one
 * transaction when every touched row is still the row the change left, as it left it, and otherwise throws
 * `UndoConflictError` without writing anything. Which row is there, and whether it was reordered since, is told by
 * identity and order change alone, never by keys or values that can come back by chance; where a record cannot say
 * (one made before rows carried them), undo refuses.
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
  createdBy: str(r.created_by), createdAt: str(r.created_at), updatedAt: str(r.updated_at), ...instanceOf(r, true),
});
const toSaveRow = (r: Row): SaveRowSnapshot => ({
  id: str(r.id), boardId: str(r.board_id), itemId: str(r.item_id), part: optStr(r.part), order: str(r.ord), note: optStr(r.note),
  savedAt: str(r.saved_at), createdBy: str(r.created_by), ...instanceOf(r, true),
});
const toItemRow = (r: Row): ItemRowSnapshot => ({
  id: str(r.id), kind: str(r.kind), json: str(r.json), createdBy: str(r.created_by), createdAt: str(r.created_at), updatedAt: str(r.updated_at), ...instanceOf(r, false),
});
const toMembershipRow = (r: Row): MembershipRowSnapshot => ({
  kitId: str(r.kit_id), itemId: str(r.item_id), part: optStr(r.part), role: str(r.role), order: str(r.ord), createdBy: str(r.created_by), ...instanceOf(r, true),
});
/** canvas_picks stores "no part" as ''; snapshots use null like every other row. */
const toPickRow = (r: Row): PickRowSnapshot => ({
  canvasId: str(r.canvas_id), itemId: str(r.item_id), part: r.part === "" || r.part == null ? null : str(r.part),
  role: optStr(r.role), ord: Number(r.ord), createdAt: str(r.created_at), ...instanceOf(r, true),
});
const toChromeRow = (r: Row): ChromeRowSnapshot => ({ scopeKey: str(r.scope_key), configJson: str(r.config_json), updatedAt: str(r.updated_at), ...instanceOf(r, false) });
/** Each table's rows (as `t`) with their instance records (row-instances.ts). */
const BOARD_ROWS = withInstances("board"), SAVE_ROWS = withInstances("save"), ITEM_ROWS = withInstances("item");
const MEMBER_ROWS = withInstances("membership"), PICK_ROWS = withInstances("pick"), CHROME_ROWS = withInstances("chrome", "t.scope_key, t.config_json, t.updated_at");

export function readBoardRow(store: Store, id: string): BoardRowSnapshot | null {
  store.ensureAgentFirstTables();
  const r = store.prepare(`${BOARD_ROWS} WHERE t.workspace_id=:workspace AND t.id=?`).get(id) as Row | undefined;
  return r ? toBoardRow(r) : null;
}
export function readSaveRow(store: Store, id: string): SaveRowSnapshot | null {
  store.ensureAgentFirstTables();
  const r = store.prepare(`${SAVE_ROWS} WHERE t.workspace_id=:workspace AND t.id=?`).get(id) as Row | undefined;
  return r ? toSaveRow(r) : null;
}
/** A board's saves in board order. */
export function readBoardSaveRows(store: Store, boardId: string): SaveRowSnapshot[] {
  store.ensureAgentFirstTables();
  return (store.prepare(`${SAVE_ROWS} WHERE t.workspace_id=:workspace AND t.board_id=? ORDER BY t.ord, t.id`).all(boardId) as Row[]).map(toSaveRow);
}
export function readItemSaveRows(store: Store, itemId: string): SaveRowSnapshot[] {
  store.ensureAgentFirstTables();
  return (store.prepare(`${SAVE_ROWS} WHERE t.workspace_id=:workspace AND t.item_id=? ORDER BY t.board_id, t.ord, t.id`).all(itemId) as Row[]).map(toSaveRow);
}
export function readItemRow(store: Store, id: string): ItemRowSnapshot | null {
  store.ensureAgentFirstTables();
  const r = store.prepare(`${ITEM_ROWS} WHERE t.workspace_id=:workspace AND t.id=?`).get(id) as Row | undefined;
  return r ? toItemRow(r) : null;
}
/** Memberships where the item is the kit or a member. */
export function readItemMembershipRows(store: Store, itemId: string): MembershipRowSnapshot[] {
  store.ensureAgentFirstTables();
  return (store.prepare(`${MEMBER_ROWS} WHERE t.workspace_id=:workspace AND (t.item_id=? OR t.kit_id=?) ORDER BY t.kit_id, t.ord`).all(itemId, itemId) as Row[]).map(toMembershipRow);
}
function readMembershipRow(store: Store, key: Pick<MembershipRowSnapshot, "kitId" | "itemId" | "part">): MembershipRowSnapshot | null {
  store.ensureAgentFirstTables();
  const r = store.prepare(`${MEMBER_ROWS} WHERE t.workspace_id=:workspace AND t.kit_id=? AND t.item_id=? AND ifnull(t.part,'')=?`).get(key.kitId, key.itemId, key.part ?? "") as Row | undefined;
  return r ? toMembershipRow(r) : null;
}
export function readItemPickRows(store: Store, itemId: string): PickRowSnapshot[] {
  store.ensureAgentFirstTables();
  return (store.prepare(`${PICK_ROWS} WHERE t.workspace_id=:workspace AND t.item_id=? ORDER BY t.canvas_id, t.ord`).all(itemId) as Row[]).map(toPickRow);
}
function readPickRow(store: Store, key: Pick<PickRowSnapshot, "canvasId" | "itemId" | "part">): PickRowSnapshot | null {
  store.ensureAgentFirstTables();
  const r = store.prepare(`${PICK_ROWS} WHERE t.workspace_id=:workspace AND t.canvas_id=? AND t.item_id=? AND t.part=?`).get(key.canvasId, key.itemId, key.part ?? "") as Row | undefined;
  return r ? toPickRow(r) : null;
}
/** Every pick on one canvas, in canvas order. */
export function readCanvasPickRows(store: Store, canvasId: string): PickRowSnapshot[] {
  store.ensureAgentFirstTables();
  return (store.prepare(`${PICK_ROWS} WHERE t.workspace_id=:workspace AND t.canvas_id=? ORDER BY t.ord, t.created_at, t.item_id, t.part`).all(canvasId) as Row[]).map(toPickRow);
}
/** Every board of the workspace, by id. */
const readAllBoardRows = (store: Store): BoardRowSnapshot[] => {
  store.ensureAgentFirstTables();
  return (store.prepare(`${BOARD_ROWS} WHERE t.workspace_id=:workspace ORDER BY t.id`).all() as Row[]).map(toBoardRow);
};
export function readChromeRow(store: Store, scopeKey: string): ChromeRowSnapshot | null {
  store.ensureAgentFirstTables();
  const r = store.prepare(`${CHROME_ROWS} WHERE t.workspace_id=:workspace AND t.scope_key=?`).get(scopeKey) as Row | undefined;
  return r ? toChromeRow(r) : null;
}
const readCoverBoardRows = (store: Store, itemId: string): BoardRowSnapshot[] => {
  store.ensureAgentFirstTables();
  return (store.prepare(`${BOARD_ROWS} WHERE t.workspace_id=:workspace AND t.cover=? ORDER BY t.id`).all(itemId) as Row[]).map(toBoardRow);
};
/** The identity of the row on each of these keys now (row-instances.ts). */
function identitiesOf(store: Store, entity: InstanceEntity, rowKeys: readonly string[]): Map<string, string> {
  if (!rowKeys.length) return new Map();
  store.ensureAgentFirstTables();
  const rows = store.prepare("SELECT row_key, identity FROM agent_row_identities WHERE workspace_id=:workspace AND entity=? AND row_key IN (SELECT value FROM json_each(?))")
    .all(entity, JSON.stringify([...new Set(rowKeys)])) as Row[];
  return new Map(rows.map((r) => [str(r.row_key), str(r.identity)]));
}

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
function storeChange(store: Store, seq: number, action: StoreChangeAction, rows: Partial<RowDiffSet>, merge?: StoreAgentChange["merge"]): StoreAgentChange {
  const full = { ...emptyRowDiffSet(), ...rows };
  const largest = Math.max(...Object.values(full).map((d) => d.length), merge?.copies.length ?? 0, merge?.duplicates.length ?? 0);
  if (largest > AGENT_CHANGE_ROWS_MAX) throw new AgentChangeTooLargeError(action, largest);
  const missing = missingItemsOf(store, full), missingBoards = missingBoardsOf(store, full), deletedCanvases = deletedCanvasesOf(store, full);
  const saveBoards = saveBoardsOf(store, full), parentBoards = parentBoardsOf(store, full), memberItems = memberItemsOf(store, full);
  const saveItems = saveItemsOf(store, full), coverItems = coverItemsOf(store, full), pickItems = pickItemsOf(store, full);
  const change = StoreAgentChangeSchema.parse({
    v: 2, kind: "store", action, rows: full, ...(merge ? { merge } : {}), at: nowIso(),
    ...(missing.length ? { missingItems: missing } : {}), ...(missingBoards.length ? { missingBoards } : {}), seq,
    ...(deletedCanvases ? { deletedCanvases } : {}), ...(saveBoards ? { saveBoards } : {}),
    ...(parentBoards ? { parentBoards } : {}), ...(memberItems ? { memberItems } : {}),
    ...(saveItems ? { saveItems } : {}), ...(coverItems ? { coverItems } : {}), ...(pickItems ? { pickItems } : {}),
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
/** Whether undo would put this save on its board: it puts the save back whole, or writes its board or slot back. */
const putsSaveOnBoard = (d: RowDiff<SaveRowSnapshot>): boolean => d.before !== null && writesAny(written("save", d), "boardId", "itemId", "part");
/**
 * For a change whose undo would put saves on boards: each of those boards as the row instance it is right after the
 * write (for a board the change removed, the instance its `rows.boards` records, which the undo puts back), so undo
 * can tell a board made again under the same id since from it (review of a50beea, B1). Undefined when undo puts no
 * save on a board.
 */
function saveBoardsOf(store: Store, rows: RowDiffSet): SaveBoard[] | undefined {
  const ids = [...new Set(rows.saves.filter(putsSaveOnBoard).map((d) => d.before!.boardId))].sort();
  if (!ids.length) return undefined;
  const recorded = new Map(rows.boards.filter((d) => d.before !== null).map((d) => [d.before!.id, d.before!.identity]));
  return ids.flatMap((id) => {
    const identity = recorded.has(id) ? recorded.get(id) : readBoardRow(store, id)?.identity;
    return identity ? [{ id, identity }] : [];
  });
}
/** A board diff whose undo writes back a parent board. */
const putsParentBack = (d: RowDiff<BoardRowSnapshot>): boolean => d.before !== null && !!d.before.parentId && writesAny(written("board", d), "parentId");
/** A kit membership the undo puts back (not one it only edits): its user items must be the instances it had. */
const putsMembershipBack = (d: RowDiff<MembershipRowSnapshot>): boolean => d.before !== null && kindOf(d) !== "edited";
/**
 * The kit and member of a membership that are user items: a generated id (u_<hex>), or any id `isRow` knows as a
 * stored or snapshotted item row, since a user item may be made under an explicit id (review of 029034c, W3). Library
 * references have no item row.
 */
const userItemsOf = (m: MembershipRowSnapshot, isRow: (id: string) => boolean = () => false): string[] =>
  [m.kitId, m.itemId].filter((id) => USER_ITEM_ID.test(id) || isRow(id));
/** Each id's identity: the one `recorded` (a row the change itself removed or wrote) or the row's as it is now. */
function instancesOf(ids: string[], recorded: Map<string, string | undefined>, now: (id: string) => string | undefined): SaveBoard[] | undefined {
  if (!ids.length) return undefined;
  return [...new Set(ids)].sort().flatMap((id) => {
    const identity = recorded.has(id) ? recorded.get(id) : now(id);
    return identity ? [{ id, identity }] : [];
  });
}
/** The board instance each parent the undo writes back had at commit (review of 6fa1183, W2). */
const parentBoardsOf = (store: Store, rows: RowDiffSet): SaveBoard[] | undefined => instancesOf(
  rows.boards.filter(putsParentBack).map((d) => d.before!.parentId!),
  new Map(rows.boards.filter((d) => d.before !== null).map((d) => [d.before!.id, d.before!.identity])), (id) => readBoardRow(store, id)?.identity);
/** The item instance each user kit or member of a membership the undo puts back had at commit (review of 6fa1183, W2). */
function memberItemsOf(store: Store, rows: RowDiffSet): SaveBoard[] | undefined {
  const recorded = new Map(rows.items.filter((d) => d.before !== null).map((d) => [d.before!.id, d.before!.identity]));
  const isRow = (id: string) => recorded.has(id) || readItemRow(store, id) !== null;
  return instancesOf(rows.memberships.filter(putsMembershipBack).flatMap((d) => userItemsOf(d.before!, isRow)), recorded, (id) => readItemRow(store, id)?.identity);
}
/** A board diff whose undo writes back a cover item. */
const putsCoverBack = (d: RowDiff<BoardRowSnapshot>): boolean => d.before !== null && !!d.before.cover && writesAny(written("board", d), "cover");
/**
 * The instance each user item had at commit, for items a save or cover the undo puts back points at (the one the
 * change itself removed, or the row as it is now). Library items have no row and are left out.
 */
function referencedItemsOf(store: Store, rows: RowDiffSet, ids: string[]): SaveBoard[] | undefined {
  const recorded = new Map(rows.items.filter((d) => d.before !== null).map((d) => [d.before!.id, d.before!.identity]));
  return instancesOf(ids.filter((id) => USER_ITEM_ID.test(id) || recorded.has(id) || readItemRow(store, id) !== null), recorded, (id) => readItemRow(store, id)?.identity);
}
const saveItemsOf = (store: Store, rows: RowDiffSet) => referencedItemsOf(store, rows, rows.saves.filter(putsSaveOnBoard).map((d) => d.before!.itemId));
const coverItemsOf = (store: Store, rows: RowDiffSet) => referencedItemsOf(store, rows, rows.boards.filter(putsCoverBack).map((d) => d.before!.cover!));
const pickItemsOf = (store: Store, rows: RowDiffSet) => referencedItemsOf(store, rows, rows.picks.filter((d) => d.before !== null && d.after === null).map((d) => d.before!.itemId));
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
/**
 * Before a forward write: every row gets its instance record (ensureInstances: older rows have none), picks that share
 * an `ord` on these canvases are parted (untiePicks), and then the change takes its number. The rows as they are now,
 * right before the change, are the position log's entries numbered below it, which its undo puts rows back among.
 */
function beginChange(store: Store, canvases: Iterable<string> = []): number {
  ensureInstances(store);
  untiePicks(store, canvases);
  return nextChangeSeq(store);
}
/** Whether reverting the change would write nothing: no rows, and (for an older put-back) no order history. */
export const isStoreChangeEmpty = (c: StoreAgentChange): boolean => Object.values(c.rows).every((d) => d.length === 0) && !c.orderHistory?.length;
const slot = (s: Pick<Save, "itemId" | "part">) => `${s.itemId}\u0000${s.part ?? ""}`;

// ---------------------------------------------------------------------------------------------------------------
// Forward operations that return their change
// ---------------------------------------------------------------------------------------------------------------

/** mergeBoards (non-preview) plus the exact change: new target saves, and the deleted sources with all their saves. */
export function mergeBoardsWithChange(store: Store, targetId: string, rawInput: MergeBoardsInput): { impact: MergeImpact; change: StoreAgentChange } {
  const input = MergeBoardsInputSchema.parse(rawInput), sourceIds = [...new Set(input.sourceIds)];
  return store.transaction(() => {
    const seq = beginChange(store), targetBefore = readBoardSaveRows(store, targetId);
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
    const change = storeChange(store, seq, "merge_boards", {
      boards: gone.map((s) => ({ before: s.board!, after: null })),
      saves: [...added.map((s) => ({ before: null, after: s })), ...gone.flatMap((s) => s.saves.map((x) => ({ before: x, after: null })))],
    }, { targetId, sourceIds, deleteSources: input.deleteSources, copies, duplicates });
    return { impact, change };
  });
}

/** store.addSaves plus the change: the saves it created (existing slots are left as they were and not recorded). A draft filed this way is saved to the library, and stays there if the save is undone. */
export function addSavesWithChange(store: Store, boardId: string, itemIds: string[], part: string | null = null): { saves: Save[]; created: boolean; change: StoreAgentChange } {
  return store.transaction(() => {
    const seq = beginChange(store), before = readBoardSaveRows(store, boardId);
    const saves = store.addSaves(boardId, itemIds, part);
    for (const id of itemIds) keepItem(store, id);
    const held = new Set(before.map((s) => s.id)), added = readBoardSaveRows(store, boardId).filter((s) => !held.has(s.id));
    return { saves, created: added.length > 0, change: storeChange(store, seq, "add_saves", { saves: added.map((s) => ({ before: null, after: s })) }) };
  });
}

/**
 * The rows a change touched as they are now, index-aligned with `change.rows` (null where the row is gone), each with
 * its identity and order change: what an undo would overwrite, read in the caller's transaction so it can be kept
 * before the undo writes. An undo writes no other row's identity or order change (a row it only re-keys to keep its
 * place keeps its order change), so these are all a caller keeps to put an undo back.
 */
export function readChangeRows(store: Store, change: StoreAgentChange): {
  boards: (BoardRowSnapshot | null)[]; items: (ItemRowSnapshot | null)[]; saves: (SaveRowSnapshot | null)[];
  memberships: (MembershipRowSnapshot | null)[]; picks: (PickRowSnapshot | null)[]; chromes: (ChromeRowSnapshot | null)[];
} {
  const { boards, items, saves, memberships, picks, chromes } = change.rows, row = <T>(d: RowDiff<T>): T => (d.after ?? d.before)!;
  return {
    boards: boards.map((d) => readBoardRow(store, row(d).id)), items: items.map((d) => readItemRow(store, row(d).id)),
    saves: saves.map((d) => readSaveRow(store, row(d).id)), memberships: memberships.map((d) => readMembershipRow(store, row(d))),
    picks: picks.map((d) => readPickRow(store, row(d))), chromes: chromes.map((d) => readChromeRow(store, row(d).scopeKey)),
  };
}

/** store.createBoard plus the change: the new board row. */
export function createBoardWithChange(store: Store, input: Parameters<Store["createBoard"]>[0]): { board: Board; change: StoreAgentChange } {
  return store.transaction(() => {
    const seq = beginChange(store), board = store.createBoard(input);
    return { board, change: storeChange(store, seq, "create_board", { boards: [{ before: null, after: readBoardRow(store, board.id)! }] }) };
  });
}

/** store.updateBoard plus the change: the board row before and after. Null, with nothing written, when there is no such board. */
export function updateBoardWithChange(store: Store, id: string, patch: Parameters<Store["updateBoard"]>[1]): { board: Board; change: StoreAgentChange } | null {
  return store.transaction(() => {
    if (!readBoardRow(store, id)) return null;
    const seq = beginChange(store), before = readBoardRow(store, id)!;
    const board = store.updateBoard(id, patch);
    if (!board) return null;
    return { board, change: storeChange(store, seq, "update_board", { boards: [{ before, after: readBoardRow(store, id)! }] }) };
  });
}

/** store.reorderBoards plus the change: every board row it rewrote (order, parent and stamp), before and after. */
export function reorderBoardsWithChange(store: Store, ids: readonly string[], parentId?: string | null): { boards: Board[]; change: StoreAgentChange } {
  return store.transaction(() => {
    const seq = beginChange(store), before = readAllBoardRows(store);
    const boards = store.reorderBoards(ids, parentId);
    return { boards, change: storeChange(store, seq, "reorder_boards", { boards: diffs(before, readAllBoardRows(store), (b) => b.id) }) };
  });
}

/** duplicateBoard (non-preview) plus the change: the new board and every save copied onto it. */
export function duplicateBoardWithChange(store: Store, boardId: string, input: DuplicateBoardInput): { impact: DuplicateImpact; boardId: string; change: StoreAgentChange } {
  return store.transaction(() => {
    const seq = beginChange(store), { boardId: copyId, ...impact } = duplicateBoard(store, boardId, input, { preview: false });
    const board = readBoardRow(store, copyId!)!;
    return {
      impact, boardId: board.id,
      change: storeChange(store, seq, "duplicate_board", {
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
    const seq = beginChange(store, [canvasId]), before = readCanvasPickRows(store, canvasId), picks = new PickStore(store);
    // The writes work only while `write` runs: one kept for later (after an await) would land outside this transaction
    // and outside the change.
    let open = true;
    const live = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A): R => {
      if (!open) throw new Error("updatePicksWithChange: pick writes are only valid while write runs");
      return fn(...args);
    };
    let result: T;
    try {
      result = write({
        canvasId, list: live(() => picks.list(canvasId)), add: live((input: AddPickInput) => picks.add(canvasId, input)),
        remove: live((itemId: string, part?: string | null) => picks.remove(canvasId, itemId, part)),
        setRole: live((itemId: string, role: string | null, part?: string | null) => picks.setRole(canvasId, itemId, role, part)),
        reorder: live((items: readonly { itemId: string; part?: string | null }[]) => picks.reorder(canvasId, items)), clear: live(() => picks.clear(canvasId)),
      });
    } finally {
      open = false; // also when write throws: the transaction rolls back, and a write kept from it must not land later
    }
    if (result !== null && typeof result === "object" && typeof (result as { then?: unknown }).then === "function") {
      (result as unknown as PromiseLike<unknown>).then(undefined, () => undefined);
      throw new TypeError("updatePicksWithChange needs a synchronous write; nothing was written");
    }
    keepUntouched(store, before, readCanvasPickRows(store, canvasId));
    const after = readCanvasPickRows(store, canvasId);
    return { result, change: storeChange(store, seq, "update_picks", { picks: diffs(before, after, pickRowKey) }) };
  });
}

/**
 * A pick the write removed and added again exactly as it was (the same role, `ord` and creation time) is
 * indistinguishable from one it never touched: nobody saw it gone, since the write is one transaction. So it keeps its
 * identity and order change (and its place in the log), the change does not record it, and earlier changes still read
 * it as theirs.
 */
function keepUntouched(store: Store, before: readonly PickRowSnapshot[], now: readonly PickRowSnapshot[]): void {
  const was = new Map(before.map((p) => [pickRowKey(p), p])), keep = new Map<string, Instance>();
  for (const p of now) {
    const b = was.get(pickRowKey(p));
    if (b?.identity && b.identity !== p.identity && same(withoutInstance(b), withoutInstance(p))) keep.set(pickRowKey(p), { identity: b.identity, placedBy: b.placedBy });
  }
  setInstances(store, "pick", keep);
  logPlacements(store, "pick", [...keep.keys()]);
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
    const seq = beginChange(store), created = store.putItem(item);
    const before = boardId === undefined ? [] : readBoardSaveRows(store, boardId);
    const saves = boardId === undefined ? [] : store.addSaves(boardId, [created.id]);
    const held = new Set(before.map((s) => s.id)), added = boardId === undefined ? [] : readBoardSaveRows(store, boardId).filter((s) => !held.has(s.id));
    return {
      item: created, saves,
      change: storeChange(store, seq, "create_item", { items: [{ before: null, after: readItemRow(store, created.id)! }], saves: added.map((s) => ({ before: null, after: s })) }),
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
    if (!readItemRow(store, item.id)) throw new StoreAccessError(404);
    const seq = beginChange(store), before = readItemRow(store, item.id)!;
    const put = store.putItem(item);
    return { item: put, change: storeChange(store, seq, "update_item", { items: [{ before, after: readItemRow(store, item.id)! }] }) };
  });
}

/** store.removeSaves plus the exact removed rows. */
export function removeSavesWithChange(store: Store, saveIds: string[]): { removed: number; change: StoreAgentChange } {
  return store.transaction(() => {
    const seq = beginChange(store), rows = dedupe(saveIds.map((id) => readSaveRow(store, id)).filter((r): r is SaveRowSnapshot => r !== null), saveRowKey);
    const removed = store.removeSaves(saveIds);
    const gone = rows.filter((r) => readSaveRow(store, r.id) === null);
    return { removed, change: storeChange(store, seq, "remove_saves", { saves: gone.map((s) => ({ before: s, after: null })) }) };
  });
}

/** removeBoardSaves (batch remove from one board) plus the exact removed rows. */
export function removeBoardSavesWithChange(store: Store, input: { boardId: string; saveIds: readonly string[] }): { changed: number; existing: number; change: StoreAgentChange } {
  return store.transaction(() => {
    const seq = beginChange(store), rows = dedupe(input.saveIds.map((id) => readSaveRow(store, id)).filter((r): r is SaveRowSnapshot => r !== null), saveRowKey);
    const res = removeBoardSaves(store, input);
    const gone = rows.filter((r) => readSaveRow(store, r.id) === null);
    return { ...res, change: storeChange(store, seq, "remove_saves", { saves: gone.map((s) => ({ before: s, after: null })) }) };
  });
}

/** copyOrMoveSaves plus the change: new destination saves and, for a move, the removed source rows. */
export function copyOrMoveSavesWithChange(
  store: Store, input: { boardId: string; saveIds: readonly string[]; destinationId: string; move: boolean },
): { changed: number; existing: number; change: StoreAgentChange } {
  return store.transaction(() => {
    const seq = beginChange(store), destBefore = new Set(readBoardSaveRows(store, input.destinationId).map((s) => s.id));
    const sources = dedupe(input.saveIds.map((id) => readSaveRow(store, id)).filter((r): r is SaveRowSnapshot => r !== null), saveRowKey);
    const res = copyOrMoveSaves(store, input);
    const added = readBoardSaveRows(store, input.destinationId).filter((s) => !destBefore.has(s.id));
    const gone = input.move ? sources.filter((r) => readSaveRow(store, r.id) === null) : [];
    return {
      ...res,
      change: storeChange(store, seq, input.move ? "move_saves" : "copy_saves", {
        saves: [...added.map((s) => ({ before: null, after: s })), ...gone.map((s) => ({ before: s, after: null }))],
      }),
    };
  });
}

/** store.moveSave plus the order keys it changed (a rebalance can rewrite every key on the board). */
export function moveSaveWithChange(store: Store, saveId: string, before: string | null, after: string | null): { order: string; change: StoreAgentChange } {
  return store.transaction(() => {
    const seq = beginChange(store), boardId = readSaveRow(store, saveId)?.boardId;
    const rowsBefore = boardId ? readBoardSaveRows(store, boardId) : [];
    const order = store.moveSave(saveId, before, after);
    const rowsAfter = boardId ? readBoardSaveRows(store, boardId) : [];
    return { order, change: storeChange(store, seq, "reorder_save", { saves: diffs(rowsBefore, rowsAfter, saveRowKey) }) };
  });
}

/** Everything deleting an item removes or edits: its row, its saves on any board, memberships, picks, cover boards. */
interface ItemSnapshot { item: ItemRowSnapshot | null; saves: SaveRowSnapshot[]; memberships: MembershipRowSnapshot[]; picks: PickRowSnapshot[]; covers: BoardRowSnapshot[] }
function snapshotItem(store: Store, id: string): ItemSnapshot {
  return {
    item: readItemRow(store, id), saves: readItemSaveRows(store, id), memberships: readItemMembershipRows(store, id),
    picks: readItemPickRows(store, id), covers: readCoverBoardRows(store, id),
  };
}
/**
 * beginChange for a delete of these items: picks on their canvases are parted first. Only for items the store holds:
 * a missing item writes nothing (Devin's review of 3955844, warning a).
 */
const beginItemDeletion = (store: Store, ids: readonly string[]): number =>
  beginChange(store, ids.filter((id) => readItemRow(store, id) !== null).flatMap((id) => readItemPickRows(store, id).map((p) => p.canvasId)));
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
    const seq = beginItemDeletion(store, candidates), snaps = candidates.map((id) => snapshotItem(store, id));
    const res = deleteSavedItems(store, input), deleted = new Set(res.items.map((i) => i.id));
    const hit = snaps.filter((s) => s.item && deleted.has(s.item.id));
    return { ...res, change: storeChange(store, seq, "delete_items", itemDeletionRows(store, hit)) };
  });
}

/**
 * store.deleteItem plus the same exact rows deleteSavedItemsWithChange records for one item, so its undo brings
 * every save back under its own id. Null (nothing written) when the store holds no such item.
 */
export function deleteItemWithChange(store: Store, id: string): { removedSaves: number; change: StoreAgentChange } | null {
  if (strictWorkspace()) store.assertOwner();
  return store.transaction(() => {
    if (!readItemRow(store, id)) return null;
    const seq = beginItemDeletion(store, [id]), snap = snapshotItem(store, id);
    const res = store.deleteItem(id);
    if (!res) return null;
    return { removedSaves: res.removedSaves, change: storeChange(store, seq, "delete_item", itemDeletionRows(store, [snap])) };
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
    if (!readBoardRow(store, id)) return null;
    const seq = beginChange(store), root = readBoardRow(store, id)!, all = readAllBoardRows(store);
    const byParent = new Map<string, BoardRowSnapshot[]>();
    for (const b of all) if (b.parentId) byParent.set(b.parentId, [...(byParent.get(b.parentId) ?? []), b]);
    const tree = [root], seen = new Set([root.id]);
    for (let i = 0; i < tree.length; i++) for (const child of byParent.get(tree[i]!.id) ?? []) if (!seen.has(child.id)) { seen.add(child.id); tree.push(child); }
    const saves = tree.flatMap((b) => readBoardSaveRows(store, b.id));
    if (!store.deleteBoard(id)) return null;
    const boards = tree.filter((b) => !readBoardRow(store, b.id)), gone = saves.filter((s) => !readSaveRow(store, s.id));
    return {
      boardIds: boards.map((b) => b.id), removedSaves: gone.length,
      change: storeChange(store, seq, "delete_board", { boards: boards.map((b) => ({ before: b, after: null })), saves: gone.map((s) => ({ before: s, after: null })) }),
    };
  });
}

/**
 * ChromeStore.set plus the exact config row before and after. Saving the config it already holds only moves its
 * stamps, so that records no row: an undo of it must not put the config back over a later edit.
 */
export function setChromeWithChange(store: Store, config: CanvasChromeConfig, scopeKey = "default"): { config: CanvasChromeConfig; change: StoreAgentChange } {
  return store.transaction(() => {
    const seq = beginChange(store), before = readChromeRow(store, scopeKey);
    const saved = new ChromeStore(store).set(CanvasChromeConfigSchema.parse(config), scopeKey);
    const edits = diffs(before ? [before] : [], [readChromeRow(store, scopeKey)!], chromeRowKey)
      .filter((d) => !(d.before && d.after && same(chromeContent(d.before), chromeContent(d.after))));
    return { config: saved, change: storeChange(store, seq, "update_chrome", { chromes: edits }) };
  });
}

/** ChromeStore.reset plus the exact config row it removed (an empty change when there was none). */
export function resetChromeWithChange(store: Store, scopeKey = "default"): { reset: boolean; change: StoreAgentChange } {
  return store.transaction(() => {
    const seq = beginChange(store), before = readChromeRow(store, scopeKey);
    const reset = new ChromeStore(store).reset(scopeKey);
    return { reset, change: storeChange(store, seq, "reset_chrome", { chromes: before ? [{ before, after: null }] : [] }) };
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
/**
 * The longest conflict message UndoConflictSchema takes. Messages name ids and keys of any length (up to three at a
 * time), so each is cut to fit when it is made, ending in an ellipsis; the conflict's entity, id and code stay whole
 * (review of a50beea, W2).
 */
const MESSAGE_MAX = 500;
const clip = (message: string): string => {
  if (message.length <= MESSAGE_MAX) return message;
  const cut = message.slice(0, MESSAGE_MAX - 1);
  return `${/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut}\u2026`;
};
/**
 * The longest conflict id UndoConflictSchema takes. A kit membership or pick is named by its whole composite key, which
 * can be longer: such an id keeps its start and ends in "…#" and 16 hex characters of the full key's SHA-256, so it still
 * names one row and the refusal stays valid (review of 6fa1183, W3).
 */
const CONFLICT_ID_MAX = 400;
function conflictId(id: string): string {
  if (id.length <= CONFLICT_ID_MAX) return id;
  const cut = id.slice(0, CONFLICT_ID_MAX - 18), hash = createHash("sha256").update(id).digest("hex").slice(0, 16);
  return `${/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut}\u2026#${hash}`;
}
const USER_ITEM_ID = /^u_[0-9a-f]{32}$/;
const label: Record<RowEntity, string> = { board: "board", item: "item", save: "save", membership: "kit membership", pick: "canvas pick", chrome: "toolbar config" };

/**
 * What undo compares as a row's content. `updatedAt` is bookkeeping, not content (a toolbar config also stamps it
 * inside its JSON). `identity` and `placedBy` say which row this is and which order change placed it: undo compares
 * them on their own. Where an ordered row sits (its order key or `ord`, its board or parent: PLACE) is not content
 * either: whether it moved is told by `placedBy` alone, and undo writes it back only with that. For a row the change
 * edited, only the content fields the edit changed count: a later, unrelated edit to the same row neither blocks the
 * undo nor is overwritten by it.
 */
type Content = Record<string, unknown>;
const withoutInstance = (r: object): Content => { const { identity: _identity, placedBy: _placedBy, ...rest } = r as Content; return rest; };
const withoutStamp = (r: object): Content => { const { updatedAt: _stamp, ...rest } = withoutInstance(r); return rest; };
/** The snapshot fields that say where an ordered row sits. */
const PLACE: Record<RowEntity, readonly string[]> = { board: ["ord", "parentId"], item: [], save: ["order", "boardId"], membership: ["order"], pick: ["ord"], chrome: [] };
/** Rows undo puts back in their order among others (the position log keeps where they sat: row-instances.ts). */
const LOGGED: ReadonlySet<RowEntity> = new Set(["save", "membership", "pick"]);
function chromeContent(r: ChromeRowSnapshot): Content {
  try {
    const parsed = JSON.parse(r.configJson) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) { const { updatedAt: _stamp, ...config } = parsed as Content; return { scopeKey: r.scopeKey, config }; }
    return { scopeKey: r.scopeKey, config: parsed };
  } catch { return { scopeKey: r.scopeKey, config: r.configJson }; }
}
/** Item JSON without the mark of a made picture that is not saved yet: saving it is not an edit, so it neither blocks an undo nor is taken back by one. */
function withoutDraft(json: string): string {
  if (!json.includes('"draft":true')) return json;
  try {
    const item = JSON.parse(json) as { provenance?: { generation?: { draft?: true } } };
    if (!item.provenance?.generation?.draft) return json;
    delete item.provenance.generation.draft;
    return JSON.stringify(item);
  } catch { return json; }
}
const contentOf = (entity: RowEntity) => (r: object): Content => {
  if (entity === "chrome") return chromeContent(r as ChromeRowSnapshot);
  const c = withoutStamp(r);
  for (const f of PLACE[entity]) delete c[f];
  if (entity === "item") c.json = withoutDraft(String(c.json));
  return c;
};
const changedFields = (b: Content, a: Content): string[] => Object.keys(b).filter((k) => !same(b[k], a[k]));
const project = (c: Content, fields: readonly string[] | null): Content => (fields ? Object.fromEntries(fields.map((k) => [k, c[k]])) : c);

type Instanced = { identity?: string; placedBy?: string };
/**
 * What a diff did to its row: made it, removed it, put another row in its place (a pick removed and added again in one
 * change: a new identity), or edited it (the same identity before and after).
 */
type DiffKind = "created" | "removed" | "replaced" | "edited";
const kindOf = (d: RowDiff<Instanced>): DiffKind => (d.before === null ? "created" : d.after === null ? "removed" : d.before.identity !== d.after.identity ? "replaced" : "edited");
/** Whether an edit moved its row: an order change placed it anew. */
const movedBy = (d: RowDiff<Instanced>): boolean => kindOf(d) === "edited" && d.before!.placedBy !== d.after!.placedBy;
/** The order key of each row undo places among others (LOGGED). */
const ORDER_KEY: Partial<Record<RowEntity, string>> = { save: "order", membership: "order", pick: "ord" };
/**
 * The snapshot fields undo writes back for a diff whose row it keeps: null for a whole row (one it puts back, or puts
 * in place of another), or for an edit the content fields it changed and, when it moved the row, where it sat: the
 * place fields it changed, and for a save, kit member or pick its order key always, so every row undo places carries
 * its key from right before the change, even where the change left the key as it was (placeRestored compares it with
 * keys from that moment only).
 */
function written(entity: RowEntity, d: RowDiff<object>): string[] | null {
  if (kindOf(d as RowDiff<Instanced>) !== "edited") return null;
  const content = contentOf(entity), fields = changedFields(content(d.before!), content(d.after!));
  const place = movedBy(d as RowDiff<Instanced>) ? PLACE[entity].filter((f) => f === ORDER_KEY[entity] || !same((d.before as Content)[f], (d.after as Content)[f])) : [];
  return [...fields, ...place];
}
const writesAny = (fields: readonly string[] | null, ...names: string[]) => fields === null || names.some((n) => fields.includes(n));

/**
 * A dependent as knownDependents records it: `<kind>:<key>#<identity>` (`-` for a row with no identity record), so a
 * dependent removed and made again on the same key is a new one.
 */
const tag = (kind: string, key: string, identity: string | null | undefined): string => `${kind}:${key}#${identity ?? "-"}`;
/** The keys of the tags of one kind (`<kind>:<key>#…`), for messages. */
const tagged = (tags: readonly string[]) => (kind: string): string[] =>
  tags.filter((t) => t.startsWith(`${kind}:`)).map((t) => { const hash = t.lastIndexOf("#"); return t.slice(kind.length + 1, hash > kind.length ? hash : undefined); });

/**
 * What a record must carry for undo to act on it, read from the record alone (planRevert refuses the rest as
 * unsupported, and putBackEvidenceProblem names it): no order history (records of 3955844 to 19e6b47); an identity on
 * each row it left, so undo can tell it is still that row; and for a save, kit member or pick it puts back or moves
 * back, the row's identity and order change (`placedBy`) and the change's number (`seq`), so undo can tell where it goes.
 */
const UNSUPPORTED = {
  history: "this put-back was recorded by an earlier version (with an order history), so it cannot be applied safely",
  identity: (entity: RowEntity, id: string) => clip(`${label[entity]} ${id} was recorded before rows carried identities, so undo cannot tell it is still that row`),
  place: (entity: RowEntity, id: string) => clip(`${label[entity]} ${id} was recorded before rows carried the order change that placed them, so undo cannot tell where it goes back`),
  board: (id: string) => clip(`save ${id} was recorded before changes named the board instance a save goes back to, so undo cannot tell its board is still that board`),
  parent: (id: string) => clip(`board ${id} was recorded before changes named the instance of the parent board it goes back under, so undo cannot tell that parent is still that board`),
  saveItem: (id: string) => clip(`save ${id} was recorded before changes named the instance of the item it holds, so undo cannot tell it is still that item`),
  coverItem: (id: string) => clip(`board ${id} was recorded before changes named the instance of its cover item, so undo cannot tell it is still that item`),
  member: (id: string) => clip(`kit membership ${id} was recorded before changes named the instances of its kit and member, so undo cannot tell they are still those items`),
};
const identityUnknown = (d: RowDiff<Instanced>): boolean => d.after !== null && d.after.identity === undefined;
/** Whether an edit changed where its row sits (its PLACE fields), whatever its `placedBy` says. */
const placeChanged = (entity: RowEntity, d: RowDiff<Instanced>): boolean =>
  kindOf(d) === "edited" && PLACE[entity].some((f) => !same((d.before as Content)[f], (d.after as Content)[f]));
/**
 * Whether undo cannot tell where a row goes back. A row it puts back, or moves back, among others (LOGGED) needs its
 * identity, its `placedBy` and the change's number. An edit that changed the row's place needs `placedBy` on both sides
 * whatever the entity: without them (picks and kit members recorded by 1825ed0 to 19e6b47) two absent values would read
 * as "not moved", and undo would report success while leaving the row where the change put it (review of a50beea, B2).
 * An edit that left the place alone needs neither.
 */
const placeUnknown = (entity: RowEntity, d: RowDiff<Instanced>, seq: number | undefined): boolean => {
  if (d.before === null) return false;
  if (placeChanged(entity, d) && (d.before.placedBy === undefined || d.after!.placedBy === undefined)) return true;
  return LOGGED.has(entity) && (kindOf(d) !== "edited" || movedBy(d)) && (d.before.placedBy === undefined || d.before.identity === undefined || seq === undefined);
};
/** Each row set of a change, with the entity its rows are and how a row is keyed in messages. */
const ROW_SETS: readonly { rows: keyof RowDiffSet; entity: RowEntity; key: (r: never) => string }[] = [
  { rows: "boards", entity: "board", key: boardRowKey }, { rows: "items", entity: "item", key: itemRowKey }, { rows: "saves", entity: "save", key: saveRowKey },
  { rows: "memberships", entity: "membership", key: membershipRowKey }, { rows: "picks", entity: "pick", key: pickRowKey }, { rows: "chromes", entity: "chrome", key: chromeRowKey },
];

/**
 * Whether a stored change, a put-back above all, carries what undo needs to act on it (UNSUPPORTED), read from the
 * record alone: null when it does; otherwise what it lacks, as the first "unsupported" conflict revertAgentChange
 * would report for it. A record that passes can still be refused for what the store holds now, never for its format.
 */
export function putBackEvidenceProblem(raw: unknown): string | null {
  const parsed = StoreAgentChangeSchema.safeParse(raw);
  if (!parsed.success) return "it is not a change record this version can read";
  const change = parsed.data;
  if (!(STORE_CHANGE_ACTIONS as readonly string[]).includes(change.action)) return `cannot undo ${change.action}`;
  if (change.orderHistory !== undefined) return UNSUPPORTED.history;
  for (const set of ROW_SETS) {
    for (const d of change.rows[set.rows] as readonly RowDiff<Instanced>[]) {
      const id = set.key((d.after ?? d.before) as never);
      if (identityUnknown(d)) return UNSUPPORTED.identity(set.entity, id);
      if (placeUnknown(set.entity, d, change.seq)) return UNSUPPORTED.place(set.entity, id);
    }
  }
  if (change.saveBoards === undefined) { const d = change.rows.saves.find(putsSaveOnBoard); if (d) return UNSUPPORTED.board(d.before!.id); }
  if (change.parentBoards === undefined) { const d = change.rows.boards.find(putsParentBack); if (d) return UNSUPPORTED.parent(d.before!.id); }
  {
    const snapshotted = new Set(change.rows.items.filter((d) => d.before !== null).map((d) => d.before!.id)), userItem = (id: string) => USER_ITEM_ID.test(id) || snapshotted.has(id);
    if (change.saveItems === undefined) { const d = change.rows.saves.find((x) => putsSaveOnBoard(x) && userItem(x.before!.itemId)); if (d) return UNSUPPORTED.saveItem(d.before!.id); }
    if (change.coverItems === undefined) { const d = change.rows.boards.find((x) => putsCoverBack(x) && userItem(x.before!.cover!)); if (d) return UNSUPPORTED.coverItem(d.before!.id); }
  }
  if (change.memberItems === undefined) {
    const snapshotted = new Set(change.rows.items.filter((d) => d.before !== null).map((d) => d.before!.id));
    const d = change.rows.memberships.find((m) => putsMembershipBack(m) && userItemsOf(m.before!, (id) => snapshotted.has(id)).length > 0);
    if (d) return UNSUPPORTED.member(conflictId(membershipRowKey(d.before!).replaceAll("\u0000", "/")));
  }
  return null;
}

function stateConflict(entity: RowEntity, id: string, current: unknown, after: unknown): UndoConflict {
  if (after === null) return { entity, id, code: "occupied", message: `${label[entity]} ${id} exists again; undo would overwrite it` };
  if (current === null) return { entity, id, code: "missing", message: `${label[entity]} ${id} was removed after this change` };
  return { entity, id, code: "changed", message: `${label[entity]} ${id} was changed after this change` };
}

function planRevert(store: Store, change: StoreAgentChange): Plan {
  store.ensureAgentFirstTables();
  const conflicts: UndoConflict[] = [], add = (c: UndoConflict) => { if (conflicts.length < CONFLICT_MAX) conflicts.push({ ...c, id: conflictId(c.id), message: clip(c.message) }); };
  /**
   * What depends on each item and board the revert deletes, as tagged rows with their identities (`dependents`, for
   * revertAgentChangeWithPutBack to record). `since` keeps only those not in the change's `knownDependents`: a put-back
   * is refused for dependents added after the undo it puts back, or removed and made again since.
   */
  const dependents: KnownDependents[] = [];
  const known = new Map((change.knownDependents ?? []).map((d) => [`${d.entity}\u0000${d.id}`, new Set(d.dependents)]));
  const since = (entity: KnownDependents["entity"], id: string, tags: readonly string[]): string[] => {
    // Past the schema's caps a dependent is left out, so it refuses the put-back as one added since: never a throw.
    const kept = tags.filter((t) => t.length <= 4096).slice(0, AGENT_CHANGE_ROWS_MAX * 2);
    if (kept.length && dependents.length < AGENT_CHANGE_ROWS_MAX * 2) dependents.push({ entity, id, dependents: kept });
    const was = known.get(`${entity}\u0000${id}`);
    return was ? tags.filter((t) => !was.has(t)) : [...tags];
  };
  const { boards, items, saves, memberships, picks, chromes } = change.rows;
  if (change.orderHistory !== undefined) {
    add({ entity: "change", id: change.action, code: "unsupported", message: UNSUPPORTED.history });
  }
  let allBefore = true;
  /**
   * Each row the change left must be the very row it left (same identity), and as it left it: an edit's changed
   * content, and for an edit that moved it, the same order change (`placedBy`) still placing it; a row it made must be
   * as it made it. A key the change emptied must still be empty. A record that cannot say which row it left (no
   * identity), or where a row it puts back goes (no order change, or no change number), is refused as unsupported.
   */
  const check = <T extends Instanced>(entity: RowEntity, ds: readonly RowDiff<T>[], key: (r: T) => string, read: (r: T) => T | null) => {
    const content = contentOf(entity), placed = PLACE[entity].length > 0;
    for (const d of ds) {
      const ref = (d.after ?? d.before)!, id = key(ref), current = read(ref), kind = kindOf(d), moved = movedBy(d);
      const fields = kind === "edited" ? changedFields(content(d.before!), content(d.after!)) : null, view = (r: T) => project(content(r), fields);
      // Whether the row there now is the row from before the change, as it was then (undone already).
      if (d.before === null ? current !== null
        : d.before.identity === undefined || current === null || current.identity !== d.before.identity || !same(view(current), view(d.before))
          || (placed && (kind !== "edited" || moved) && current.placedBy !== d.before.placedBy)) allBefore = false;
      if (d.after !== null) {
        if (identityUnknown(d)) add({ entity, id, code: "unsupported", message: UNSUPPORTED.identity(entity, id) });
        else if (current === null || current.identity !== d.after.identity) add(stateConflict(entity, id, null, d.after));
        else if (moved && current.placedBy !== d.after.placedBy) add({ entity, id, code: "changed", message: `${label[entity]} ${id} was reordered after this change` });
        else if (!same(view(current), view(d.after))) add(stateConflict(entity, id, current, d.after));
      } else if (current !== null) add(stateConflict(entity, id, current, null));
      // A record that cannot say where the row goes cannot show it was undone already either. One that cannot say which
      // row it is was refused for that above: one refusal per row.
      if (placeUnknown(entity, d, change.seq)) { allBefore = false; if (!identityUnknown(d)) add({ entity, id, code: "unsupported", message: UNSUPPORTED.place(entity, id) }); }
    }
  };
  check("board", boards, boardRowKey, (r) => readBoardRow(store, r.id));
  check("item", items, itemRowKey, (r) => readItemRow(store, r.id));
  check("save", saves, saveRowKey, (r) => readSaveRow(store, r.id));
  check("membership", memberships, membershipRowKey, (r) => readMembershipRow(store, r));
  check("pick", picks, pickRowKey, (r) => readPickRow(store, r));
  check("chrome", chromes, chromeRowKey, (r) => readChromeRow(store, r.scopeKey));
  // Every row is already the row from before the change, as it was, and at least one row the undo would bring back is
  // back: this change was reverted already. When the change only created rows, their absence cannot tell a revert
  // from a delete, so those stay "missing".
  const restoresRows = Object.values(change.rows).some((ds) => (ds as RowDiff<unknown>[]).some((d) => d.before !== null));
  if (allBefore && restoresRows && conflicts.length > 0) return { conflicts: [{ entity: "change", id: change.action, code: "already_undone", message: "this change was undone already" }], dependents: [], apply: () => { throw new Error("nothing to apply"); } };

  // What exists once the revert is done (for dependency and slot checks).
  const boardsGone = new Set(boards.filter((d) => d.before === null).map((d) => d.after!.id));
  const boardsBack = new Map(boards.filter((d) => d.before !== null).map((d) => [d.before!.id, d.before!]));
  // A save or cover the undo puts back must point at the item instance it had at commit, or the one this undo puts back
  // (review of 949c02d, item 5). Items with no recorded instance (library items, ones gone at commit) are not compared.
  const itemsBackAt = new Map(items.filter((d) => d.before !== null).map((d) => [d.before!.id, d.before!.identity]));
  const saveItemIdentity = new Map((change.saveItems ?? []).map((i) => [i.id, i.identity]));
  const coverItemIdentity = new Map((change.coverItems ?? []).map((i) => [i.id, i.identity]));
  const pickItemIdentity = new Map((change.pickItems ?? []).flatMap((i) => (i.identity !== undefined ? [[i.id, i.identity] as const] : [])));
  const itemReplaced = (recorded: Map<string, string>, id: string) => {
    const was = recorded.get(id);
    return was !== undefined && (itemsBackAt.has(id) ? itemsBackAt.get(id) : readItemRow(store, id)?.identity) !== was;
  };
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
  /** Item JSON the undo writes back, by id: what those items will read as once it is done. */
  const jsonBack = new Map(items.filter((d) => d.before && writesAny(written("item", d), "json")).map((d) => [d.before!.id, d.before!.json]));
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
  const parentBoardIdentity = new Map((change.parentBoards ?? []).map((b) => [b.id, b.identity]));
  for (const d of boards) if (d.before) {
    const b = d.before, fields = written("board", d);
    if (fields === null) author("board", b.id, b.createdBy);
    if (writesAny(fields, "parentId") && b.parentId) {
      // The parent must be the instance it was at commit, or the one this undo puts back (review of 6fa1183, W2).
      if (!boardExistsAfter(b.parentId)) add({ entity: "board", id: b.id, code: "dependency_missing", message: `parent board ${b.parentId} of board ${b.id} is gone` });
      else if (change.parentBoards === undefined) add({ entity: "board", id: b.id, code: "unsupported", message: UNSUPPORTED.parent(b.id) });
      else {
        const willBe = boardsBack.has(b.parentId) ? boardsBack.get(b.parentId)!.identity : readBoardRow(store, b.parentId)?.identity;
        const was = parentBoardIdentity.get(b.parentId);
        if (was === undefined || willBe !== was) add({ entity: "board", id: b.id, code: "dependency_missing", message: `parent board ${b.parentId} of board ${b.id} was deleted and made again after this change` });
      }
    }
    if (writesAny(fields, "slug")) {
      const slugTaken = store.prepare("SELECT id FROM boards WHERE workspace_id=:workspace AND slug=? AND id<>?").get(b.slug, b.id) as Row | undefined;
      if (slugTaken && !boardsGone.has(str(slugTaken.id))) add({ entity: "board", id: b.id, code: "occupied", message: `board link ${b.slug} is now used by board ${str(slugTaken.id)}` });
    }
    if (writesAny(fields, "cover") && b.cover && !itemExistsAfter(b.cover)) add({ entity: "board", id: b.id, code: "dependency_missing", message: `cover item ${b.cover} of board ${b.id} is gone` });
    else if (writesAny(fields, "cover") && b.cover && itemReplaced(coverItemIdentity, b.cover)) add({ entity: "board", id: b.id, code: "dependency_missing", message: `cover item ${b.cover} of board ${b.id} was deleted and made again after this change` });
  }
  // The parent each board will have once the undo is done: the one it writes back, or the one the board has now. A
  // board whose written-back parent leads to itself through a parent it has now (a board moved inside it since)
  // would make a loop. A loop made only of parents the undo writes back is older data, put back as it was.
  const parentsBack = new Map(boards.filter((d) => d.before && writesAny(written("board", d), "parentId")).map((d) => [d.before!.id, d.before!.parentId]));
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
    // Its sub-boards, its saves the change does not account for, and items that stay (read as the undo leaves them)
    // and list it among their boards, each tagged with its row identity: one removed and made again since is new.
    const kids = (store.prepare(`${BOARD_ROWS} WHERE t.workspace_id=:workspace AND t.parent_id=? ORDER BY t.id`).all(id) as Row[]).map(toBoardRow).filter((k) => !boardsGone.has(k.id));
    const extra = readBoardSaveRows(store, id).filter((s) => !savesTouched.has(s.id));
    const listing = itemsListingBoard(id), listingIds = identitiesOf(store, "item", listing);
    const added = since("board", id, [...kids.map((k) => tag("board", k.id, k.identity)), ...extra.map((s) => tag("save", s.id, s.identity)), ...listing.map((i) => tag("item", i, listingIds.get(i)))]);
    const of = tagged(added);
    const newKids = of("board"), newSaves = of("save"), newListing = of("item");
    if (newKids.length) add({ entity: "board", id, code: "dependents_added", message: `board ${id} now has sub-board${newKids.length === 1 ? "" : "s"} ${newKids.slice(0, 3).join(", ")}` });
    if (newSaves.length) add({ entity: "board", id, code: "dependents_added", message: `board ${id} has ${newSaves.length} save${newSaves.length === 1 ? "" : "s"} added after this change` });
    if (newListing.length) add({ entity: "board", id, code: "dependents_added", message: `board ${id} is listed by item${newListing.length === 1 ? "" : "s"} ${newListing.slice(0, 3).join(", ")}` });
  }
  // Boards whose cover the undo itself settles: it deletes them, or writes their cover back.
  const coversSettled = new Set([...boardsGone, ...boards.filter((d) => d.before && d.after && writesAny(written("board", d), "cover")).map((d) => d.before!.id)]);
  for (const id of itemsGone) {
    // Its saves, kit memberships and picks the change does not account for; boards that made it their cover (deleting
    // the item would leave that cover pointing at nothing) other than those the undo settles; items that stay (as they
    // will read once the undo is done) and still point at it; and anyone's favorite of it.
    // Each is tagged with its row identity (row-instances.ts): one removed and made again since is a new dependent,
    // whenever that happened (Devin's reviews of d41f8f1, warning A, 3955844 and 19e6b47).
    const memberRows = readItemMembershipRows(store, id).filter((m) => !membershipsTouched.has(membershipRowKey(m)));
    const pickRows = readItemPickRows(store, id).filter((p) => !picksTouched.has(pickRowKey(p)));
    const naming = [...itemsNaming(id)], namingIds = identitiesOf(store, "item", naming);
    const tags = [
      ...readItemSaveRows(store, id).filter((s) => !savesTouched.has(s.id)).map((s) => tag("save", s.id, s.identity)),
      ...memberRows.map((m) => tag("member", membershipRowKey(m), m.identity)),
      ...pickRows.map((p) => tag("pick", pickRowKey(p), p.identity)),
      ...readCoverBoardRows(store, id).filter((b) => !coversSettled.has(b.id)).map((b) => tag("cover", b.id, b.identity)),
      ...naming.map((u) => tag("item", u, namingIds.get(u))),
      ...(store.prepare(`SELECT f.user_id, i.identity FROM favorites f LEFT JOIN agent_row_identities i ON i.workspace_id=f.workspace_id AND i.entity='favorite'
        AND i.row_key=(f.user_id || char(0) || f.item_id) WHERE f.workspace_id=:workspace AND f.item_id=? ORDER BY f.user_id`).all(id) as Row[]).map((r) => tag("favorite", str(r.user_id), optStr(r.identity))),
    ];
    const of = tagged(since("item", id, tags));
    if (of("save").length || of("member").length || of("pick").length) add({ entity: "item", id, code: "dependents_added", message: `item ${id} was saved, picked or added to a kit after this change` });
    const covers = of("cover"), users = of("item");
    if (covers.length) add({ entity: "item", id, code: "dependents_added", message: `item ${id} became the cover of board${covers.length === 1 ? "" : "s"} ${covers.slice(0, 3).join(", ")} after this change` });
    if (users.length) add({ entity: "item", id, code: "dependents_added", message: `item ${id} is used by item${users.length === 1 ? "" : "s"} ${users.slice(0, 3).join(", ")} since this change` });
    if (of("favorite").length) add({ entity: "item", id, code: "dependents_added", message: `item ${id} was made a favorite since this change` });
  }
  for (const d of items) if (d.before && d.after === null) author("item", d.before.id, d.before.createdBy);
  // An item row the undo writes is put back as its stored text, so that text must be a valid item: this one. The user
  // items it names must still be there (or have been gone already when the change committed, as missingItems says).
  for (const d of items) if (d.before && writesAny(written("item", d), "json", "kind")) {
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
  // The board each save goes back on must be the instance it sat on (saveBoards), or the one this undo puts back: not
  // one deleted and made again under its id since (review of a50beea, B1).
  const saveBoardIdentity = new Map((change.saveBoards ?? []).map((b) => [b.id, b.identity]));
  for (const d of saves) {
    const s = d.before, fields = d.before ? written("save", d) : null;
    if (!s || !writesAny(fields, "boardId", "itemId", "part")) continue;
    if (fields === null) author("save", s.id, s.createdBy);
    if (!boardExistsAfter(s.boardId)) add({ entity: "save", id: s.id, code: "dependency_missing", message: `board ${s.boardId} of save ${s.id} is gone` });
    else if (change.saveBoards === undefined) add({ entity: "save", id: s.id, code: "unsupported", message: UNSUPPORTED.board(s.id) });
    else {
      const willBe = boardsBack.has(s.boardId) ? boardsBack.get(s.boardId)!.identity : readBoardRow(store, s.boardId)?.identity;
      const was = saveBoardIdentity.get(s.boardId);
      if (was === undefined || willBe !== was) add({ entity: "save", id: s.id, code: "dependency_missing", message: `board ${s.boardId} of save ${s.id} was deleted and made again after this change` });
    }
    if (!itemExistsAfter(s.itemId)) add({ entity: "save", id: s.id, code: "dependency_missing", message: `item ${s.itemId} of save ${s.id} is gone` });
    else if (itemReplaced(saveItemIdentity, s.itemId)) add({ entity: "save", id: s.id, code: "dependency_missing", message: `item ${s.itemId} of save ${s.id} was deleted and made again after this change` });
    const slotKey = `${s.boardId}\u0000${slot(s)}`;
    if (restoredSlots.has(slotKey)) add({ entity: "save", id: s.id, code: "occupied", message: `save ${s.id} and ${restoredSlots.get(slotKey)} restore the same board slot` });
    restoredSlots.set(slotKey, s.id);
    const holder = store.prepare("SELECT id FROM saves WHERE workspace_id=:workspace AND board_id=? AND item_id=? AND ifnull(part,'')=? AND id<>?").get(s.boardId, s.itemId, s.part ?? "", s.id) as Row | undefined;
    if (holder && !savesTouched.has(str(holder.id))) add({ entity: "save", id: s.id, code: "occupied", message: `board ${s.boardId} already holds item ${s.itemId}${s.part ? ` part ${s.part}` : ""} as save ${str(holder.id)}` });
  }
  const memberItemIdentity = new Map((change.memberItems ?? []).map((i) => [i.id, i.identity]));
  const itemsBackIdentity = new Map(items.filter((d) => d.before !== null).map((d) => [d.before!.id, d.before!.identity]));
  for (const m of memberships) if (m.before && kindOf(m) !== "edited") {
    const b = m.before, id = membershipRowKey(b).replaceAll("\u0000", "/");
    author("membership", id, b.createdBy);
    if (!itemExistsAfter(b.kitId) || !itemExistsAfter(b.itemId)) { add({ entity: "membership", id, code: "dependency_missing", message: `kit ${b.kitId} or member ${b.itemId} is gone` }); continue; }
    // Its user kit and member must be the instances they were at commit, or the ones this undo puts back (review of
    // 6fa1183, W2). Ones already gone at commit are put back as the reference stood.
    const isRow = (ref: string) => memberItemIdentity.has(ref) || itemsBackIdentity.has(ref) || readItemRow(store, ref) !== null;
    const refs = userItemsOf(b, isRow).filter((ref) => !missingBefore.has(ref));
    if (!refs.length) continue;
    if (change.memberItems === undefined) { add({ entity: "membership", id, code: "unsupported", message: UNSUPPORTED.member(id) }); continue; }
    const replaced = refs.filter((ref) => {
      const was = memberItemIdentity.get(ref), willBe = itemsBackIdentity.has(ref) ? itemsBackIdentity.get(ref) : readItemRow(store, ref)?.identity;
      return was === undefined || willBe !== was;
    });
    if (replaced.length) add({ entity: "membership", id, code: "dependency_missing", message: `item${replaced.length === 1 ? "" : "s"} ${replaced.join(" and ")} of kit membership ${id} ${replaced.length === 1 ? "was" : "were"} deleted and made again after this change` });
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
    else if (itemReplaced(pickItemIdentity, p.before.itemId)) add({ entity: "pick", id, code: "dependency_missing", message: `item ${p.before.itemId} of a canvas pick was deleted and made again after this change` });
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

/** Snapshot field -> column: what undo writes back, the fields an edit changed or (all of them) a row put in place of another. */
const BOARD_COLUMNS = { slug: "slug", title: "title", description: "description", cover: "cover", parentId: "parent_id", isPrivate: "is_private", ord: "ord", createdBy: "created_by", createdAt: "created_at", updatedAt: "updated_at" };
const ITEM_COLUMNS = { kind: "kind", json: "json", createdBy: "created_by", createdAt: "created_at", updatedAt: "updated_at" };
const SAVE_COLUMNS = { boardId: "board_id", itemId: "item_id", part: "part", order: "ord", note: "note", savedAt: "saved_at", createdBy: "created_by" };
const MEMBERSHIP_COLUMNS = { role: "role", order: "ord", createdBy: "created_by" };
const PICK_COLUMNS = { role: "role", ord: "ord", createdAt: "created_at" };
const sqlValue = (v: unknown) => (typeof v === "boolean" ? (v ? 1 : 0) : (v as string | number | null));

/**
 * Writes `fields` of `row` back (null: every column, the row's own stamp included), stamping `updated_at` with `stamp`
 * when given (an edit undone is an edit now).
 */
function writeFields(store: Store, table: string, columns: Record<string, string>, fields: readonly string[] | null, row: Content, where: string, whereArgs: readonly unknown[], stamp: string | null): void {
  const set = (fields ?? Object.keys(columns)).filter((f) => f in columns);
  if (!set.length) return;
  const sql = [...set.map((f) => `${columns[f]}=?`), ...(stamp ? ["updated_at=?"] : [])].join(", ");
  const args = [...set.map((f) => sqlValue(row[f])), ...(stamp ? [stamp] : [])];
  store.prepare(`UPDATE ${table} SET ${sql} WHERE workspace_id=:workspace AND ${where}`).run(...(args as never[]), ...(whereArgs as never[]));
}

/**
 * The order an undo leaves a group in. The rows already there (`existing`, in their order now) keep that order, and
 * the restored rows (`restored`, in their order) keep theirs. Each restored row goes right after the last row, in the
 * order now, that sat below it at a moment when both were there as the instances they are now, or first in the group
 * when none did. Each frame is one such moment: the existing rows whose keys it gives (`rows`: index in `existing` and
 * key then) and each restored row's key then (`keyOf`, undefined when it was not there then as it is put back). On
 * equal keys the restored row goes first. Keys are only ever compared within one frame.
 */
function insertRestored<T, K>(existing: readonly T[], restored: readonly T[], frames: readonly { rows: readonly { i: number; k: K }[]; keyOf: (r: T) => K | undefined }[], cmp: (a: K, b: K) => number): T[] {
  // Per frame: the rows by key then, and the furthest index now among each prefix of them.
  const sorted = frames.map((f) => {
    const rows = [...f.rows].sort((x, y) => cmp(x.k, y.k) || x.i - y.i);
    let m = -1;
    return { keys: rows.map((x) => x.k), upTo: rows.map((x) => (m = Math.max(m, x.i))), keyOf: f.keyOf };
  });
  const after = new Map<number, T[]>(); // index in `existing` (-1: the start) -> restored rows right after it
  let last = -1;
  for (const r of restored) {
    for (const f of sorted) {
      const k = f.keyOf(r);
      if (k === undefined) continue;
      let lo = 0, hi = f.keys.length; // how many rows sat strictly below it then
      while (lo < hi) { const mid = (lo + hi) >> 1; if (cmp(f.keys[mid]!, k) < 0) lo = mid + 1; else hi = mid; }
      if (lo > 0) last = Math.max(last, f.upTo[lo - 1]!);
    }
    const list = after.get(last);
    if (list) list.push(r); else after.set(last, [r]);
  }
  const out: T[] = [...(after.get(-1) ?? [])];
  existing.forEach((r, i) => { out.push(r, ...(after.get(i) ?? [])); });
  return out;
}

/** How each ordered group is read: a board's saves, a kit's members, a canvas's picks, in their listing order. */
const GROUPS: Record<PlacedEntity, { group: string; order: string; numeric: boolean }> = {
  save: { group: "board_id", order: "t.ord, t.id", numeric: false },
  membership: { group: "kit_id", order: "t.ord, t.item_id, ifnull(t.part,'')", numeric: false },
  pick: { group: "canvas_id", order: "t.ord, t.created_at, t.item_id, t.part", numeric: true },
};
type OrderKey = string | number;
interface Placed { rowKey: string; key: OrderKey }
const byKey = (a: OrderKey, b: OrderKey) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Integer order (picks): unless every row in `out` has an `ord` above the one before it, the rows are numbered in that
 * order: `dense` (an undo) 0..n-1, as PickStore.reorder numbers a canvas; otherwise each row whose `ord` the row
 * before it now reaches or passes moves to one past it, and the rows before the first tie, and gaps, are left alone.
 * Returns the new `ord`s.
 */
function numberUp(out: readonly Placed[], dense = false): Map<string, OrderKey> {
  const keys = new Map<string, OrderKey>();
  if (out.every((r, i) => i === 0 || Number(out[i - 1]!.key) < Number(r.key))) return keys;
  let prev = dense ? -1 : -Infinity;
  for (const r of out) {
    const next = dense ? prev + 1 : Math.max(Number(r.key), prev + 1);
    if (next !== Number(r.key)) keys.set(r.rowKey, next);
    prev = next;
  }
  return keys;
}
/**
 * Fractional order keys (saves, kit members): each run of restored rows in `out` keeps its keys where they fall
 * between the rows around it; the restored rows on or past a neighbour's key get new keys there. Rows that were not
 * restored keep theirs. A run with no room (equal keys around it) or keys fractional-indexing cannot read keeps its keys.
 */
function keyRuns(out: readonly Placed[], restored: (r: Placed) => boolean): Map<string, OrderKey> {
  const keys = new Map<string, OrderKey>();
  const rekey = (run: readonly Placed[], lo: string | null, hi: string | null) => {
    if (!run.length || (lo !== null && hi !== null && lo >= hi)) return;
    try { generateNKeysBetween(lo, hi, run.length).forEach((k, n) => keys.set(run[n]!.rowKey, k)); } catch { /* keys fractional-indexing cannot read: keep them */ }
  };
  for (let i = 0; i < out.length;) {
    if (!restored(out[i]!)) { i++; continue; }
    let j = i;
    while (j < out.length && restored(out[j]!)) j++;
    const run = out.slice(i, j), lo = i > 0 ? String(out[i - 1]!.key) : null, hi = j < out.length ? String(out[j]!.key) : null;
    const ok = run.filter((r) => (lo === null || String(r.key) > lo) && (hi === null || String(r.key) < hi));
    if (!ok.length) rekey(run, lo, hi);
    else {
      const first = run.indexOf(ok[0]!), last = run.indexOf(ok[ok.length - 1]!);
      rekey(run.slice(0, first), lo, String(ok[0]!.key));
      rekey(run.slice(last + 1), String(ok[ok.length - 1]!.key), hi);
    }
    i = j;
  }
  return keys;
}

/**
 * Puts the saves, kit members or picks an undo wrote back (`restored`: row key -> its board, kit or canvas) in their
 * places among the rows there now, as of the change numbered `seq`: the rows as they were right before it are the
 * position log's entries numbered below it (row-instances.ts).
 *
 * A row there now counts as one that was there then only while it is the same row instance (identity), never by its
 * key or values, which can come back by chance. Its key then is its key in the log as that instance right before the
 * change, or, for a row an earlier change took away and its undo put back, right before that earlier change
 * (readLastPlaces), wherever undos or a person moved it since. Keys from different moments are never compared: a row
 * read as of an earlier moment is compared with a restored row only when the log shows the restored row there at that
 * moment as the instance and order change it is put back as (readStatesAt), with its key then. Each restored row goes
 * after the last of the rows there now, in the order now, that sat below it so compared (insertRestored); rows added
 * since, and rows it cannot be compared with, keep their order and follow the restored rows next to them. Undo then
 * writes the keys that order needs: restored rows that no longer fit between their neighbours get new keys there
 * (saves, kit members), and a canvas whose picks no longer rise in that order is numbered 0..n-1 in it (numberUp).
 * Every write runs in quiet mode, so a row re-keyed only to keep its place keeps its `placed_by`. Returns the row keys
 * it re-keyed.
 */
function placeRestored(store: Store, entity: PlacedEntity, restored: ReadonlyMap<string, string>, seq: number): string[] {
  const g = GROUPS[entity], e = INSTANCE_ENTITIES[entity], rekeyed: string[] = [];
  const read = store.prepare(`${withInstances(entity, `t.ord AS ord, ${e.key("t")} AS row_key`)} WHERE t.workspace_id=:workspace AND t.${g.group}=? ORDER BY ${g.order}`);
  const setKey = store.prepare(`UPDATE ${e.table} AS t SET ord=? WHERE t.workspace_id=:workspace AND ${e.key("t")}=?`);
  const asKey = (v: unknown): OrderKey => (g.numeric ? Number(v) : str(v));
  for (const groupId of new Set(restored.values())) {
    const rows = (read.all(groupId) as Row[]).map((r) => ({ rowKey: str(r.row_key), key: asKey(r.ord), identity: optStr(r.identity), placedBy: optStr(r.placed_by) }));
    const isRestored = (r: Placed) => restored.get(r.rowKey) === groupId;
    const kept = rows.filter((r) => !isRestored(r)), back = rows.filter(isRestored);
    // The rows there now that were there before, grouped by the moment their key is from.
    const byMoment = new Map<number, { i: number; k: OrderKey }[]>();
    const index = new Map(kept.map((r, i) => [r.rowKey, i]));
    for (const [rowKey, p] of readLastPlaces(store, entity, kept.map((r) => ({ ...r, group: groupId })), seq)) {
      const i = index.get(rowKey)!, list = byMoment.get(p.at), x = { i, k: asKey(p.key) };
      if (list) list.push(x); else byMoment.set(p.at, [x]);
    }
    const frames = [...byMoment].map(([at, list]) => {
      // Right before the change, each restored row sat where undo wrote it back (written(): its key from then).
      if (at === seq - 1) return { rows: list, keyOf: (r: (typeof back)[number]): OrderKey | undefined => r.key };
      const states = readStatesAt(store, entity, back.map((r) => r.rowKey), at), keys = new Map<string, OrderKey>();
      for (const r of back) {
        const st = states.get(r.rowKey);
        if (st && st.key !== null && st.identity === r.identity && st.placedBy === r.placedBy && st.group === groupId) keys.set(r.rowKey, asKey(st.key));
      }
      return { rows: list, keyOf: (r: (typeof back)[number]) => keys.get(r.rowKey) };
    });
    const out = insertRestored(kept, back, frames, byKey);
    for (const [rowKey, key] of g.numeric ? numberUp(out, true) : keyRuns(out, isRestored)) { setKey.run(key, rowKey); rekeyed.push(rowKey); }
  }
  return rekeyed;
}

/**
 * Before an agent change writes or removes picks on these canvases: one where two picks share an `ord` (older data)
 * has the picks from each tie on bumped up just enough to part them, in its listing order (numberUp), so the change
 * never records a tie (its undo could only break one by guessing). The order stays as it was, so the bumps run in
 * quiet mode: each pick keeps its `placed_by`, and every earlier change still reads it as the row it placed.
 */
function untiePicks(store: Store, canvasIds: Iterable<string>): void {
  const key = INSTANCE_ENTITIES.pick.key("t");
  for (const canvasId of new Set(canvasIds)) {
    const rows = (store.prepare(`SELECT ${key} AS row_key, t.ord AS ord FROM canvas_picks t WHERE t.workspace_id=:workspace AND t.canvas_id=? ORDER BY ${GROUPS.pick.order}`).all(canvasId) as Row[])
      .map((r) => ({ rowKey: str(r.row_key), key: Number(r.ord) }));
    const keys = numberUp(rows);
    if (!keys.size) continue;
    const set = store.prepare(`UPDATE canvas_picks AS t SET ord=? WHERE t.workspace_id=:workspace AND ${key}=?`);
    quietly(store, () => { for (const [rowKey, ord] of keys) set.run(ord, rowKey); });
  }
}

/**
 * Writes the change's `before` rows back, in quiet mode (row-instances.ts): each row written back whole, or moved back,
 * takes the identity and order change it had (written first, so the row triggers keep them; a row recorded without an
 * identity, older data, is a new row), and rows re-keyed only to keep their places keep theirs.
 */
function applyRevert(store: Store, change: StoreAgentChange): UndoCounts {
  return quietly(store, () => {
    const { boards, items, saves, memberships, picks, chromes } = change.rows, now = nowIso();
    const instances = <T extends Instanced>(entity: InstanceEntity, ds: readonly RowDiff<T>[], key: (r: T) => string) =>
      setInstances(store, entity, new Map(ds.filter((d) => d.before !== null && (kindOf(d) !== "edited" || movedBy(d))).map((d) => [key(d.before!), { identity: d.before!.identity, placedBy: d.before!.placedBy }])));
    instances("board", boards, boardRowKey); instances("item", items, itemRowKey); instances("save", saves, saveRowKey);
    instances("membership", memberships, membershipRowKey); instances("pick", picks, pickRowKey); instances("chrome", chromes, chromeRowKey);
    // 0. Toolbar chrome rows stand alone: put back the exact row it removed (or replaced), the earlier config of one it
    // edited (stamped now, as any edit is), or remove the one it made.
    const delChrome = store.prepare("DELETE FROM chrome_configs WHERE workspace_id=:workspace AND scope_key=?");
    const putChrome = store.prepare("INSERT INTO chrome_configs (workspace_id, scope_key, config_json, updated_at) VALUES (:workspace, ?, ?, ?) ON CONFLICT(workspace_id, scope_key) DO UPDATE SET config_json=excluded.config_json, updated_at=excluded.updated_at");
    for (const d of chromes) {
      const kind = kindOf(d);
      if (kind === "created") delChrome.run(d.after!.scopeKey);
      // An edit that changed nothing but its stamps (recorded before setChromeWithChange dropped those) has nothing to undo.
      else if (kind === "edited") { if (written("chrome", d)!.length) putChrome.run(d.before!.scopeKey, restampChrome(d.before!.configJson, now), now); }
      else putChrome.run(d.before!.scopeKey, d.before!.configJson, d.before!.updatedAt);
    }
    // 1. Rows with no dependents first: saves, memberships, picks the change made.
    const delSave = store.prepare("DELETE FROM saves WHERE workspace_id=:workspace AND id=?");
    for (const d of saves) if (d.before === null) delSave.run(d.after!.id);
    const delMember = store.prepare("DELETE FROM memberships WHERE workspace_id=:workspace AND kit_id=? AND item_id=? AND ifnull(part,'')=?");
    for (const d of memberships) if (d.before === null) delMember.run(d.after!.kitId, d.after!.itemId, d.after!.part ?? "");
    const delPick = store.prepare("DELETE FROM canvas_picks WHERE workspace_id=:workspace AND canvas_id=? AND item_id=? AND part=?");
    for (const d of picks) if (d.before === null) delPick.run(d.after!.canvasId, d.after!.itemId, d.after!.part ?? "");
    // 2. Items and boards the change made.
    const delItem = store.prepare("DELETE FROM items WHERE workspace_id=:workspace AND id=?");
    for (const d of items) if (d.before === null) delItem.run(d.after!.id);
    const goneBoards = boards.filter((d) => d.before === null).map((d) => d.after!.id).sort((a, b) => depth(store, b) - depth(store, a));
    const delBoard = store.prepare("DELETE FROM boards WHERE workspace_id=:workspace AND id=?");
    for (const id of goneBoards) delBoard.run(id);
    // 3. Boards it removed back as their exact rows. A parent that is coming back too is linked once every board is in,
    // so the order of the rows (or a parent cycle in older data) never trips the parent foreign key. A board's order
    // goes back exactly as it was: boards are ordered by `ord` and creation time, never placed among others.
    const back = boards.filter((d) => kindOf(d) === "removed").map((d) => d.before!), backIds = new Set(back.map((b) => b.id));
    const insBoard = store.prepare("INSERT INTO boards (workspace_id, created_by, id, slug, title, description, cover, parent_id, is_private, created_at, updated_at, ord) VALUES (:workspace, ?,?,?,?,?,?,?,?,?,?,?)");
    for (const b of back) insBoard.run(b.createdBy, b.id, b.slug, b.title, b.description, b.cover, b.parentId && backIds.has(b.parentId) ? null : b.parentId, b.isPrivate ? 1 : 0, b.createdAt, b.updatedAt, b.ord);
    const linkBoard = store.prepare("UPDATE boards SET parent_id=? WHERE workspace_id=:workspace AND id=?");
    for (const b of back) if (b.parentId && backIds.has(b.parentId)) linkBoard.run(b.parentId, b.id);
    for (const d of boards) if (d.before && d.after) { const fields = written("board", d); writeFields(store, "boards", BOARD_COLUMNS, fields, d.before, "id=?", [d.before.id], fields ? now : null); }
    // 4. Items back, then the rows that point at them. An item that gets another picture back loses what was read from
    // the one it had (its caption, tags and colours describe the wrong picture).
    const insights = items.some((d) => d.before && d.after && pictureOf(d.before.json) !== pictureOf(d.after.json)) && store.withInsights(hasItemInsightsSchema);
    const insItem = store.prepare("INSERT INTO items (workspace_id, created_by, id, kind, json, created_at, updated_at) VALUES (:workspace, ?,?,?,?,?,?)");
    for (const d of items) if (d.before) {
      const kept = d.after && !readItem(readItemRow(store, d.before.id)?.json ?? "")?.provenance.generation?.draft, i = kept ? { ...d.before, json: withoutDraft(d.before.json) } : d.before;
      if (d.after) { const fields = written("item", d); writeFields(store, "items", ITEM_COLUMNS, fields, i, "id=?", [i.id], fields ? now : null); if (insights && pictureOf(i.json) !== pictureOf(d.after.json)) store.withInsights((db) => resetInsight(db, store.scope.workspaceId, i.id)); }
      else insItem.run(i.createdBy, i.id, i.kind, i.json, i.createdAt, i.updatedAt);
    }
    // Saves, kit members and picks put back whole or moved back: row key -> its board, kit or canvas, for placeRestored.
    const insSave = store.prepare("INSERT INTO saves (workspace_id, created_by, id, board_id, item_id, part, ord, note, saved_at) VALUES (:workspace, ?,?,?,?,?,?,?,?)");
    const placedSaves = new Map<string, string>();
    for (const d of saves) if (d.before) {
      const s = d.before, kind = kindOf(d);
      if (kind === "removed") insSave.run(s.createdBy, s.id, s.boardId, s.itemId, s.part, s.order, s.note, s.savedAt);
      else writeFields(store, "saves", SAVE_COLUMNS, written("save", d), s, "id=?", [s.id], null);
      if (kind !== "edited" || movedBy(d)) placedSaves.set(saveRowKey(s), s.boardId);
    }
    const insMember = store.prepare("INSERT INTO memberships (workspace_id, created_by, kit_id, item_id, part, role, ord) VALUES (:workspace, ?,?,?,?,?,?)");
    const placedMembers = new Map<string, string>();
    for (const d of memberships) if (d.before) {
      const m = d.before, kind = kindOf(d);
      if (kind === "removed") insMember.run(m.createdBy, m.kitId, m.itemId, m.part, m.role, m.order);
      else writeFields(store, "memberships", MEMBERSHIP_COLUMNS, written("membership", d), m, "kit_id=? AND item_id=? AND ifnull(part,'')=?", [m.kitId, m.itemId, m.part ?? ""], null);
      if (kind !== "edited" || movedBy(d)) placedMembers.set(membershipRowKey(m), m.kitId);
    }
    const insPick = store.prepare("INSERT INTO canvas_picks (workspace_id, canvas_id, item_id, part, role, ord, created_at) VALUES (:workspace, ?,?,?,?,?,?)");
    const placedPicks = new Map<string, string>();
    for (const d of picks) if (d.before) {
      const p = d.before, kind = kindOf(d);
      if (kind === "removed") insPick.run(p.canvasId, p.itemId, p.part ?? "", p.role, p.ord, p.createdAt);
      else writeFields(store, "canvas_picks", PICK_COLUMNS, written("pick", d), p, "canvas_id=? AND item_id=? AND part=?", [p.canvasId, p.itemId, p.part ?? ""], null);
      if (kind !== "edited" || movedBy(d)) placedPicks.set(pickRowKey(p), p.canvasId);
    }
    // 5. Their places, as of right before the change (planRevert refuses a row it would place without `seq`), and the
    // log of where every row it wrote (or re-keyed) now sits.
    const place = <T>(entity: PlacedEntity, restored: ReadonlyMap<string, string>, ds: readonly RowDiff<T>[], key: (r: T) => string) => {
      const rekeyed = restored.size && change.seq !== undefined ? placeRestored(store, entity, restored, change.seq) : [];
      logPlacements(store, entity, [...ds.filter((d) => d.before !== null).map((d) => key(d.before!)), ...rekeyed]);
    };
    place("save", placedSaves, saves, saveRowKey);
    place("membership", placedMembers, memberships, membershipRowKey);
    place("pick", placedPicks, picks, pickRowKey);
    // A merge undo leaves the target board touched now, like any other save change.
    if (change.merge && readBoardRow(store, change.merge.targetId)) store.prepare("UPDATE boards SET updated_at=? WHERE workspace_id=:workspace AND id=?").run(now, change.merge.targetId);
    return { boards: boards.length, items: items.length, saves: saves.length, memberships: memberships.length, picks: picks.length, nodes: 0, chromes: chromes.length };
  });
}

/** The picture an item's JSON is analysed by, as comparable text: a new video under the same poster changes nothing. */
function pictureOf(json: string): string {
  try { return JSON.stringify(insightRef(JSON.parse(json) as StashItem)); } catch { return json; }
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

/** Two row snapshots compared whole (every column, order keys and stamps included), key order aside. */
const sameSnapshot = (a: unknown, b: unknown): boolean => {
  const canonical = (v: unknown) => JSON.stringify(v ?? null, (_k, x: unknown) =>
    (x !== null && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, (x as Record<string, unknown>)[k]])) : x));
  return canonical(a) === canonical(b);
};

/**
 * revertAgentChange, plus the change whose revert puts back what this revert wrote (`putBack`), for a caller that must
 * be able to compensate when the rest of its undo fails. Both are read in one transaction.
 *
 * `putBack` is an ordinary change: for each row the change names that the revert wrote, that row right before the
 * revert (`before`) and right after it (`after`), each with its identity and order change. It names no other row: a
 * row the revert only re-keyed to keep its place (keeping its order change) is not the put-back's to move back. Its
 * `seq` is taken right before the revert, after every row got its instance record (ensureInstances): reverting it puts
 * its rows back among the rows as they were right before this revert, as any undo does (placeRestored), and refuses,
 * as any undo does, when a row it would move back was reordered since, or is not the row it recorded.
 * `missingItems`, `missingBoards` and `deletedCanvases` are read for its rows right after the revert, as a forward
 * change reads them right after its write, and so is `knownDependents`: what depends on each item and board it would
 * delete, by row identity, so only dependents added (or made again) after now refuse it. `putBack` has no `at` or
 * `mediaHoldId`. Throws as revertAgentChange does, writing nothing.
 */
export function revertAgentChangeWithPutBack(store: Store, rawChange: StoreAgentChange): { counts: UndoCounts; putBack: StoreAgentChange } {
  const change = StoreAgentChangeSchema.parse(rawChange);
  return store.transaction(() => {
    ensureInstances(store);
    const seq = nextChangeSeq(store), before = readChangeRows(store, change);
    const counts = revertAgentChange(store, change), after = readChangeRows(store, change);
    const rows = Object.fromEntries((Object.keys(change.rows) as (keyof RowDiffSet)[]).map((k) => [
      k, (change.rows[k] as readonly unknown[]).map((_, i) => ({ before: before[k][i] ?? null, after: after[k][i] ?? null })).filter((d) => !sameSnapshot(d.before, d.after)),
    ])) as unknown as RowDiffSet;
    const missing = missingItemsOf(store, rows), missingBoards = missingBoardsOf(store, rows), deletedCanvases = deletedCanvasesOf(store, rows);
    const saveBoards = saveBoardsOf(store, rows), parentBoards = parentBoardsOf(store, rows), memberItems = memberItemsOf(store, rows);
    const saveItems = saveItemsOf(store, rows), coverItems = coverItemsOf(store, rows), pickItems = pickItemsOf(store, rows);
    const putBack = StoreAgentChangeSchema.parse({
      v: change.v, kind: change.kind, action: change.action, rows, ...(change.merge ? { merge: change.merge } : {}),
      ...(missing.length ? { missingItems: missing } : {}), ...(missingBoards.length ? { missingBoards } : {}), seq, ...(deletedCanvases ? { deletedCanvases } : {}),
      ...(saveBoards ? { saveBoards } : {}), ...(parentBoards ? { parentBoards } : {}), ...(memberItems ? { memberItems } : {}),
      ...(saveItems ? { saveItems } : {}), ...(coverItems ? { coverItems } : {}), ...(pickItems ? { pickItems } : {}),
    });
    const knownDependents = planRevert(store, putBack).dependents;
    return { counts, putBack: knownDependents.length ? StoreAgentChangeSchema.parse({ ...putBack, knownDependents }) : putBack };
  });
}

/**
 * Restores the `before` rows of a store change in one transaction (nested inside the caller's, if any). Throws
 * UndoConflictError, writing nothing, when any touched row is not the row the change left, as it left it (planRevert),
 * or a restore would collide; throws StoreAccessError when the actor may not make the inverse writes.
 */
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
