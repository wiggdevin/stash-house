import { z } from "zod";

/**
 * Typed agent changes (receipt entries) and the exact snapshots their inverses restore.
 *
 * A receipt stores `changes` as plain records, so every change below is also a valid legacy record. Version 2
 * changes carry `v: 2`; anything else is a legacy (version 1) change and keeps its old, untyped undo path.
 *
 * Every v2 change is a set of exact before/after states. Undo reads the current state, refuses with typed conflicts
 * when it no longer matches `after`, and otherwise writes `before` back in one transaction. A state of `null` means
 * "absent".
 *
 * What undo compares (field-level rules, @stash/data agent-changes.ts):
 * - A row the change made, removed or put in place of another must be that very row (same `identity`), compared whole.
 * - A row the change edited must be the same row, and only the content fields that edit changed are compared and
 *   written back: a later edit to other fields of the row neither refuses the undo nor is overwritten by it.
 *   `updatedAt` is never content, and a toolbar config's embedded `updatedAt` is ignored too.
 * - Where an ordered row sits (order key or `ord`, board or parent) is not content: whether it moved since is told by
 *   `placedBy` alone, and its place is written back only while `placedBy` is unchanged. An edit that changed the
 *   place without `placedBy` on both sides is refused as unsupported.
 *
 * What undo writes back exactly: ids, parts, notes, authors, and for a row it puts back whole (one the change removed)
 * its own timestamps. The exceptions:
 * - An undone edit is an edit now: a board or item edit undone is stamped `updatedAt` = the time of the undo, a toolbar
 *   config edit undone too (its embedded `updatedAt` as well), and a merge undone stamps its target board.
 * - Order keys are placed, not copied: a save, kit member or pick put back goes among the rows there now (see `seq`
 *   on StoreAgentChangeSchema), and when its recorded key no longer fits between its new neighbours it gets a new
 *   fractional key there (saves, kit members), or the canvas's picks are numbered 0..n-1 (picks).
 */

export const AGENT_CHANGE_VERSION = 2 as const;

const rowId = z.string().min(1).max(200);
const nullableText = z.string().nullable();
const orderKey = z.string().min(1).max(200);
const stamp = z.string().max(64);
const canvasIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
/**
 * Upper bound on rows of one kind in one change (a merge that deletes its sources records each source save twice
 * over: once added to the target, once removed with its board). @stash/data refuses a bigger change with
 * `AgentChangeTooLargeError` before anything is written.
 */
export const AGENT_CHANGE_ROWS_MAX = 20_000;

// ---------------------------------------------------------------------------------------------------------------
// Exact row snapshots (one per table row, as stored)
// ---------------------------------------------------------------------------------------------------------------

/**
 * The identity of one row (@stash/data row-instances.ts): 32 lowercase hex characters, new for every row put in a
 * table, whoever writes it, and given back with the row by undo and put-back. Ids, keys, contents and times can all
 * come back on a new row (a board or save made again under its id, a pick added again on its key); an identity never
 * does. Two rows are the same row only when their identities match.
 */
export const RowIdentitySchema = z.string().regex(/^[0-9a-f]{32}$/);
/**
 * The order change that last placed one board, save, kit member or pick (@stash/data row-instances.ts), in the same
 * form: new for every write that moves the row (a new order key, `ord`, board or parent), given back by undo and
 * put-back with the place they write back, and kept when an undo only re-keys a row to keep its place among others.
 * Undo tells whether a row was reordered since a change by this alone, never by its key, which can come back.
 */
export const PlacedBySchema = RowIdentitySchema;

/**
 * Every snapshot carries `identity`, and those of ordered rows `placedBy`, as the change read them. Changes recorded
 * before they existed have none (kit members and picks recorded by 1825ed0 to 19e6b47 have `identity` alone): undo
 * cannot show that a row there now is the row such a change recorded, or where a row it puts back belongs, so it
 * refuses those undos as unsupported.
 */
const instance = { identity: RowIdentitySchema.optional() };
const placed = { ...instance, placedBy: PlacedBySchema.optional() };

export const BoardRowSnapshotSchema = z.strictObject({
  // The store sets no length limit on titles or links, so snapshots take any stored value.
  id: rowId, slug: z.string().min(1), title: z.string(), description: nullableText, cover: nullableText,
  parentId: nullableText, isPrivate: z.boolean(), ord: z.number().int(),
  createdBy: rowId, createdAt: stamp, updatedAt: stamp, ...placed,
});
export type BoardRowSnapshot = z.infer<typeof BoardRowSnapshotSchema>;

export const SaveRowSnapshotSchema = z.strictObject({
  id: rowId, boardId: rowId, itemId: rowId, part: nullableText, order: orderKey, note: nullableText,
  savedAt: stamp, createdBy: rowId, ...placed,
});
export type SaveRowSnapshot = z.infer<typeof SaveRowSnapshotSchema>;

export const MembershipRowSnapshotSchema = z.strictObject({
  kitId: rowId, itemId: rowId, part: nullableText, role: z.string().min(1).max(100), order: orderKey, createdBy: rowId, ...placed,
});
export type MembershipRowSnapshot = z.infer<typeof MembershipRowSnapshotSchema>;

export const PickRowSnapshotSchema = z.strictObject({
  canvasId: rowId, itemId: rowId, part: nullableText, role: nullableText, ord: z.number().int(), createdAt: stamp, ...placed,
});
export type PickRowSnapshot = z.infer<typeof PickRowSnapshotSchema>;

/**
 * A user item row; `json` is the stored StashItem text, kept verbatim so a restore is byte-exact. It must read as a
 * JSON object naming this row's id and kind: a snapshot that is not this item is a corrupt change, never restored.
 * (@stash/data checks the whole item against StashItemSchema before an undo writes it.)
 */
export const ItemRowSnapshotSchema = z.strictObject({
  id: rowId, kind: z.string().min(1).max(60), json: z.string().min(2), createdBy: rowId, createdAt: stamp, updatedAt: stamp, ...instance,
}).superRefine((row, ctx) => {
  let item: unknown;
  try { item = JSON.parse(row.json); } catch { ctx.addIssue({ code: "custom", path: ["json"], message: "item JSON cannot be read" }); return; }
  const o = item && typeof item === "object" && !Array.isArray(item) ? (item as { id?: unknown; kind?: unknown }) : null;
  if (!o || o.id !== row.id || o.kind !== row.kind) ctx.addIssue({ code: "custom", path: ["json"], message: "item JSON is not this row's item" });
});
export type ItemRowSnapshot = z.infer<typeof ItemRowSnapshotSchema>;

/** A toolbar chrome config row; `configJson` is the stored text, kept verbatim. */
export const ChromeRowSnapshotSchema = z.strictObject({
  scopeKey: z.string().min(1).max(120), configJson: z.string().min(2), updatedAt: stamp, ...instance,
});
export type ChromeRowSnapshot = z.infer<typeof ChromeRowSnapshotSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Row diffs: exact before/after per row; undo restores `before` when the row still equals `after`
// ---------------------------------------------------------------------------------------------------------------

export const ROW_ENTITIES = ["board", "item", "save", "membership", "pick", "chrome"] as const;
export type RowEntity = (typeof ROW_ENTITIES)[number];

export const boardRowKey = (r: Pick<BoardRowSnapshot, "id">): string => r.id;
export const saveRowKey = (r: Pick<SaveRowSnapshot, "id">): string => r.id;
export const itemRowKey = (r: Pick<ItemRowSnapshot, "id">): string => r.id;
export const membershipRowKey = (r: Pick<MembershipRowSnapshot, "kitId" | "itemId" | "part">): string => `${r.kitId}\u0000${r.itemId}\u0000${r.part ?? ""}`;
export const pickRowKey = (r: Pick<PickRowSnapshot, "canvasId" | "itemId" | "part">): string => `${r.canvasId}\u0000${r.itemId}\u0000${r.part ?? ""}`;
export const chromeRowKey = (r: Pick<ChromeRowSnapshot, "scopeKey">): string => r.scopeKey;

function rowDiff<T extends z.ZodType>(row: T, key: (r: z.infer<T>) => string) {
  return z.strictObject({ before: row.nullable(), after: row.nullable() }).superRefine((d, ctx) => {
    const { before: b, after: a } = d as { before: z.infer<T> | null; after: z.infer<T> | null };
    if (b === null && a === null) ctx.addIssue({ code: "custom", message: "a row diff needs before or after" });
    else if (b !== null && a !== null && key(b) !== key(a)) ctx.addIssue({ code: "custom", message: "before and after must be the same row" });
  });
}
export const BoardRowDiffSchema = rowDiff(BoardRowSnapshotSchema, boardRowKey);
export const SaveRowDiffSchema = rowDiff(SaveRowSnapshotSchema, saveRowKey);
export const ItemRowDiffSchema = rowDiff(ItemRowSnapshotSchema, itemRowKey);
export const MembershipRowDiffSchema = rowDiff(MembershipRowSnapshotSchema, membershipRowKey);
export const PickRowDiffSchema = rowDiff(PickRowSnapshotSchema, pickRowKey);
export const ChromeRowDiffSchema = rowDiff(ChromeRowSnapshotSchema, chromeRowKey);
export type RowDiff<T> = { before: T | null; after: T | null };

export const RowDiffSetSchema = z.strictObject({
  boards: z.array(BoardRowDiffSchema).max(AGENT_CHANGE_ROWS_MAX).default([]),
  items: z.array(ItemRowDiffSchema).max(AGENT_CHANGE_ROWS_MAX).default([]),
  saves: z.array(SaveRowDiffSchema).max(AGENT_CHANGE_ROWS_MAX).default([]),
  memberships: z.array(MembershipRowDiffSchema).max(AGENT_CHANGE_ROWS_MAX).default([]),
  picks: z.array(PickRowDiffSchema).max(AGENT_CHANGE_ROWS_MAX).default([]),
  chromes: z.array(ChromeRowDiffSchema).max(64).default([]),
});
export type RowDiffSet = z.infer<typeof RowDiffSetSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Merge details (what a merge preview and its receipt report)
// ---------------------------------------------------------------------------------------------------------------

/** A source save whose item and part the target already held: it is not copied, and the target save stays. */
export const MergeDuplicateSchema = z.strictObject({
  sourceBoardId: rowId, sourceSaveId: rowId, targetSaveId: rowId, itemId: rowId, part: nullableText,
});
export type MergeDuplicate = z.infer<typeof MergeDuplicateSchema>;

/** Source save -> the new target save made from it, in target order. */
export const MergeCopySchema = z.strictObject({ sourceBoardId: rowId, sourceSaveId: rowId, targetSaveId: rowId });
export type MergeCopy = z.infer<typeof MergeCopySchema>;

export const MergeDetailsSchema = z.strictObject({
  targetId: rowId,
  sourceIds: z.array(rowId).min(1).max(20),
  deleteSources: z.boolean(),
  copies: z.array(MergeCopySchema).max(AGENT_CHANGE_ROWS_MAX),
  duplicates: z.array(MergeDuplicateSchema).max(AGENT_CHANGE_ROWS_MAX),
});
export type MergeDetails = z.infer<typeof MergeDetailsSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Version 2 changes
// ---------------------------------------------------------------------------------------------------------------

export const STORE_CHANGE_ACTIONS = [
  "create_board", "update_board", "delete_board", "reorder_boards", "merge_boards", "duplicate_board",
  "add_saves", "remove_saves", "move_saves", "copy_saves", "reorder_save",
  "create_item", "update_item", "delete_item", "delete_items", "update_picks",
  "update_chrome", "reset_chrome",
] as const;
export const StoreChangeActionSchema = z.enum(STORE_CHANGE_ACTIONS);
export type StoreChangeAction = z.infer<typeof StoreChangeActionSchema>;

/**
 * A canvas that was already soft-deleted when a change committed: its deletion stamp then, and how many times it had
 * been restored by then (`restores`; a record without it counts as 0). Two deletions with the same stamp are told
 * apart by the restore between them.
 */
export const DeletedCanvasSchema = z.strictObject({ canvasId: rowId, deletedAt: stamp.min(1), restores: z.number().int().nonnegative().optional() });
export type DeletedCanvas = z.infer<typeof DeletedCanvasSchema>;

/**
 * Changes recorded by 3955844 to 19e6b47 (none on main) carry these: an arrival record (the workspace's change number
 * when a kit member or pick arrived), and on put-backs, each row's order history. Undo no longer keeps either: rows
 * are told apart by identity and order changes by `placedBy`. They still parse (shape only), so such a record is
 * refused as unsupported (orderHistory) or read without them (arrivals), never failed as corrupt.
 */
const arrivalSeq = z.number().int().nonnegative().nullable();
export const RowArrivalSchema = z.discriminatedUnion("entity", [
  z.strictObject({ entity: z.literal("membership"), kitId: rowId, itemId: rowId, part: nullableText, afterSeq: arrivalSeq }),
  z.strictObject({ entity: z.literal("pick"), canvasId: rowId, itemId: rowId, part: nullableText, afterSeq: arrivalSeq }),
]);
export type RowArrival = z.infer<typeof RowArrivalSchema>;

const orderMoves = z.array(z.strictObject({ seq: z.number().int().nonnegative(), fromKey: orderKey, toKey: orderKey })).max(10_000);
const arrivalRecord = z.number().int().nonnegative().nullable();

export const OrderHistorySchema = z.strictObject({
  entity: z.enum(["save", "membership", "pick"]),
  rowKey: z.string().min(1).max(4096),
  moves: orderMoves,
  arrival: arrivalRecord,
  after: z.strictObject({ moves: orderMoves, arrival: arrivalRecord }).optional(),
});
export type OrderHistory = z.infer<typeof OrderHistorySchema>;

/**
 * For a put-back: what already depended on an item or board its revert deletes, right after the undo it puts back,
 * as tagged rows with their identities (`save:<saveId>#<identity>`, `item:<itemId>#<identity>`,
 * `board:<boardId>#<identity>`, `cover:<boardId>#<identity>`, `member:<rowKey>#<identity>`, `pick:<rowKey>#<identity>`,
 * `favorite:<userId>#<identity>`). Its revert is refused for every dependent not listed: one added since, or one removed
 * and made again under the same id or key.
 */
export const KnownDependentsSchema = z.strictObject({
  entity: z.enum(["item", "board"]),
  id: rowId,
  dependents: z.array(z.string().min(1).max(4096)).min(1).max(AGENT_CHANGE_ROWS_MAX * 2),
});
export type KnownDependents = z.infer<typeof KnownDependentsSchema>;

/**
 * A board a save undo puts back sits on, as the row instance it was when the change committed (`identity`). Undo puts a
 * save back on a board only while the board under that id is that instance, or is the one the same undo puts back:
 * a board deleted and made again under the same id since is another board (review of a50beea, B1).
 */
export const SaveBoardSchema = z.strictObject({ id: rowId, identity: RowIdentitySchema });
export type SaveBoard = z.infer<typeof SaveBoardSchema>;

/** Id of the durable media hold a change takes on the uploads its rows reference (`mh_` + 32 hex). */
export const MediaHoldIdSchema = z.string().regex(/^mh_[0-9a-f]{32}$/);

/**
 * A change to user-store rows (boards, items, saves, memberships, picks, toolbar chrome).
 *
 * `mediaHoldId` names the media hold written in the same transaction as the change, when its rows reference
 * uploads. The hold keeps those bytes until the change is recorded on a receipt (which releases it), so media an
 * undo needs is never swept while the change is only in a run's memory or journal.
 *
 * `at` is when the change committed.
 *
 * `missingItems` lists user items that rows undo would put back referenced while they did not exist when the change
 * committed (a save, cover or kit membership already pointing at a deleted item). Undo puts those references back
 * as they were instead of refusing them as gone.
 *
 * `missingBoards` lists boards that item rows undo would put back list in their `boards` while neither the store nor
 * the library held them when the change committed. Undo puts such a list back as it was, and refuses one that adds
 * back a board deleted since (whatever its id looks like); a board the item lists now as well is left as it is.
 *
 * `seq` numbers the change among its workspace's changes (a counter the store keeps, taken before the change writes,
 * so it orders changes made in the same millisecond too). The store logs where each save, kit member and pick sits,
 * with its identity and `placedBy`, under the counter at each write (@stash/data row-instances.ts). Undo puts a row
 * back right after the last row there now, in the order now, that sat below it right before `seq` as the same row
 * instance (or, for a row taken away and put back since, right before it was taken away, when the restored row was
 * there then as it is put back); keys from different moments are never compared. Rows added since, and rows it cannot
 * be compared with, keep their order and follow the rows put back next to them. A row put back on a board, in a kit
 * or on a canvas needs `seq`, its identity and its `placedBy`: without them it is refused as unsupported. A restored
 * row never shares an order key (or `ord`) with a row undo did not write.
 *
 * `deletedCanvases` is present when undo would put canvas picks back: the canvases of those picks that were already
 * soft-deleted when the change committed, each with its deletion stamp and restore count (empty when none was). Undo
 * puts a pick back on a deleted canvas only when it is still that same deletion (same stamp, no restore since); a
 * canvas deleted since, even in the same millisecond, is refused. A change without it (recorded earlier) falls back to
 * comparing the deletion time with `at`.
 *
 * Undo acts on a row only while it is the very row the change left (same `identity`), and writes back a row's place
 * only while no order change has placed it since (same `placedBy`); a row it puts back gets the identity and
 * `placedBy` the change recorded. It never decides either by a key, a value or a time, which can all come back by
 * chance: where the record cannot say (a change recorded without identities), it refuses as unsupported.
 *
 * A put-back (@stash/data revertAgentChangeWithPutBack: the change that undoes an undo) is a change like any other.
 * It names only rows its undo's change named, as each was right before and right after the undo, and its `seq` is
 * taken right before the undo, so its revert puts rows back among the rows as they were then. `knownDependents`
 * (put-backs only) lists what already depended on each item and board its revert deletes when the undo ran, so those
 * do not refuse it.
 *
 * `saveBoards` is present when undo would put a save on a board (one it removed, or moved off a board): each board
 * those saves sit on, with the row identity it had when the change committed (for a board the change removed, the one
 * in its `rows.boards`). Undo refuses to put a save back on a board under that id that is another instance (deleted and
 * made again since) and allows the instance the same undo puts back. A record without it that would put a save on a
 * board (recorded before it existed) is refused as unsupported.
 *
 * `parentBoards` and `memberItems` do the same for the other rows an undo leans on by id: each board it puts back as
 * a board's parent, and each user item (kit or member) of a kit membership it puts back, with the identity it had
 * when the change committed. A record without the list that needs it is refused as unsupported (review of 6fa1183, W2).
 * `saveItems` and `coverItems` do the same for the user item each save it puts back holds (part saves included) and
 * each board cover it writes back: an item deleted and made again under its id since is another item, so undo
 * refuses rather than point the save or cover at it.
 *
 * A changed placement needs evidence on both sides: an edit that changed a row's order key, `ord`, board or parent
 * must carry `placedBy` before and after (and, for a save, kit member or pick, its identity and the change's `seq`), or
 * it is refused as unsupported. An edit that left the place alone needs none.
 *
 * `arrivals` and `orderHistory` are read only from records of 3955844 to 19e6b47 (see above): a record with
 * `orderHistory` is refused as unsupported.
 */
export const StoreAgentChangeSchema = z.strictObject({
  v: z.literal(AGENT_CHANGE_VERSION),
  kind: z.literal("store"),
  action: StoreChangeActionSchema,
  rows: RowDiffSetSchema,
  merge: MergeDetailsSchema.optional(),
  mediaHoldId: MediaHoldIdSchema.optional(),
  at: z.iso.datetime().optional(),
  missingItems: z.array(z.string().min(1).max(256)).max(AGENT_CHANGE_ROWS_MAX * 2).optional(),
  missingBoards: z.array(z.string().min(1).max(256)).max(AGENT_CHANGE_ROWS_MAX * 2).optional(),
  seq: z.number().int().positive().optional(),
  deletedCanvases: z.array(DeletedCanvasSchema).max(AGENT_CHANGE_ROWS_MAX).optional(),
  arrivals: z.array(RowArrivalSchema).max(AGENT_CHANGE_ROWS_MAX * 2).optional(),
  orderHistory: z.array(OrderHistorySchema).max(AGENT_CHANGE_ROWS_MAX * 4).optional(),
  knownDependents: z.array(KnownDependentsSchema).max(AGENT_CHANGE_ROWS_MAX * 2).optional(),
  saveBoards: z.array(SaveBoardSchema).max(AGENT_CHANGE_ROWS_MAX * 2).optional(),
  parentBoards: z.array(SaveBoardSchema).max(AGENT_CHANGE_ROWS_MAX).optional(),
  memberItems: z.array(SaveBoardSchema).max(AGENT_CHANGE_ROWS_MAX * 2).optional(),
  saveItems: z.array(SaveBoardSchema).max(AGENT_CHANGE_ROWS_MAX * 2).optional(),
  coverItems: z.array(SaveBoardSchema).max(AGENT_CHANGE_ROWS_MAX).optional(),
  pickItems: z.array(z.strictObject({ id: rowId, identity: RowIdentitySchema.optional() })).max(AGENT_CHANGE_ROWS_MAX).optional(),
});
export type StoreAgentChange = z.infer<typeof StoreAgentChangeSchema>;

export const CANVAS_CHANGE_ACTIONS = ["remove_nodes", "edit_nodes"] as const;
export const CanvasChangeActionSchema = z.enum(CANVAS_CHANGE_ACTIONS);
export type CanvasChangeAction = z.infer<typeof CanvasChangeActionSchema>;

/**
 * The inverse of a canvas change, owned by @stash/doc (for remove_nodes: `NodeRemovalInverse`,
 * kind "canvas-node-removal", version 1). @stash/schema keeps it opaque but JSON-safe and tagged, and @stash/doc
 * validates it (`parseNodeRemovalInverse`) before restoring on a freshly loaded Y.Doc.
 */
export const CanvasInverseSchema = z.looseObject({
  kind: z.string().regex(/^[a-z][a-z0-9-]{0,59}$/),
  version: z.number().int().positive(),
});
export type CanvasInverse = z.infer<typeof CanvasInverseSchema>;

/**
 * Where a canvas removal's own write ends: Yjs client id (decimal) -> the clock that write reaches. The canvas holds
 * the removal exactly when its state vector reaches every clock. A clock of 0 would always look held, so each is at
 * least 1.
 */
export const CanvasRemovalClocksSchema = z.record(z.string().regex(/^(0|[1-9]\d{0,9})$/), z.number().int().min(1).max(Number.MAX_SAFE_INTEGER))
  .refine((c) => { const n = Object.keys(c).length; return n >= 1 && n <= 16; }, "clocks names 1 to 16 client ids");
export type CanvasRemovalClocks = z.infer<typeof CanvasRemovalClocksSchema>;

/**
 * A change to one canvas document, undone by @stash/doc from its own inverse payload.
 *
 * `clocks` (optional: changes recorded without them stay readable) are where the run's own canvas write ends.
 * `mediaHoldId` names the media hold taken on the uploads the inverse references, as for store changes.
 */
export const CanvasAgentChangeSchema = z.strictObject({
  v: z.literal(AGENT_CHANGE_VERSION),
  kind: z.literal("canvas"),
  action: CanvasChangeActionSchema,
  canvasId: canvasIdSchema,
  nodeIds: z.array(z.string().min(1).max(100)).min(1).max(500),
  inverse: CanvasInverseSchema,
  clocks: CanvasRemovalClocksSchema.optional(),
  mediaHoldId: MediaHoldIdSchema.optional(),
});
export type CanvasAgentChange = z.infer<typeof CanvasAgentChangeSchema>;

export const AgentChangeV2Schema = z.discriminatedUnion("kind", [StoreAgentChangeSchema, CanvasAgentChangeSchema]);
export type AgentChangeV2 = z.infer<typeof AgentChangeV2Schema>;

/** A version 1 change as routes have recorded it so far (`{ action, ... }` or `{ trashId, ... }`). */
export type LegacyAgentChange = Record<string, unknown>;

export type ParsedAgentChange =
  | { version: 2; change: AgentChangeV2 }
  | { version: 1; change: LegacyAgentChange }
  | { version: "invalid"; change: Record<string, unknown>; error: string };

export const isAgentChangeV2 = (raw: unknown): boolean =>
  typeof raw === "object" && raw !== null && (raw as { v?: unknown }).v === AGENT_CHANGE_VERSION;

/**
 * Whether a record is a typed change envelope: it names a version (`v`, any value) or a typed kind ("store",
 * "canvas"). Legacy records carry neither; they are `{ action, ... }` or `{ trashId, ... }` as routes recorded them.
 */
const isTypedEnvelope = (raw: Record<string, unknown>): boolean => raw.v !== undefined || raw.kind === "store" || raw.kind === "canvas";

/**
 * Reads one stored receipt change. A typed envelope must be `v: 2` and parse as a typed change: one of another
 * version (a newer server's), with no version, or corrupt is "invalid", never treated as legacy, so it can never
 * reach a legacy undo path that would act on its fields. Every other record is a legacy change and stays on its
 * existing undo path.
 */
export function parseAgentChange(raw: Record<string, unknown>): ParsedAgentChange {
  if (!isTypedEnvelope(raw)) return { version: 1, change: raw };
  if (!isAgentChangeV2(raw)) {
    const error = raw.v === undefined ? "a typed change must name its version" : `unsupported change version ${String(JSON.stringify(raw.v)).slice(0, 40)}`;
    return { version: "invalid", change: raw, error };
  }
  const parsed = AgentChangeV2Schema.safeParse(raw);
  return parsed.success
    ? { version: 2, change: parsed.data }
    : { version: "invalid", change: raw, error: parsed.error.issues[0]?.message ?? "invalid change" };
}

export const emptyRowDiffSet = (): RowDiffSet => ({ boards: [], items: [], saves: [], memberships: [], picks: [], chromes: [] });

// ---------------------------------------------------------------------------------------------------------------
// Undo outcome
// ---------------------------------------------------------------------------------------------------------------

export const UNDO_CONFLICT_CODES = [
  /** a row or node the change made (or changed) is gone */
  "missing",
  /** a row or node the change made (or changed) was edited since */
  "changed",
  /** the id or unique slot the restore needs is taken by something else */
  "occupied",
  /** a parent board, board or item the restore needs is gone */
  "dependency_missing",
  /** removing what the change made would also remove rows added since (e.g. new saves on a merged board) */
  "dependents_added",
  /** the receipt was undone already */
  "already_undone",
  /** the change cannot be undone by this server (unknown action, corrupt record) */
  "unsupported",
] as const;
export const UndoConflictCodeSchema = z.enum(UNDO_CONFLICT_CODES);
export type UndoConflictCode = z.infer<typeof UndoConflictCodeSchema>;

export const UndoConflictSchema = z.strictObject({
  entity: z.enum([...ROW_ENTITIES, "canvas_node", "receipt", "change"]),
  id: z.string().max(400),
  code: UndoConflictCodeSchema,
  message: z.string().max(500),
});
export type UndoConflict = z.infer<typeof UndoConflictSchema>;

export const UndoCountsSchema = z.strictObject({
  boards: z.number().int().nonnegative(), items: z.number().int().nonnegative(), saves: z.number().int().nonnegative(),
  memberships: z.number().int().nonnegative(), picks: z.number().int().nonnegative(), nodes: z.number().int().nonnegative(),
  chromes: z.number().int().nonnegative().optional(),
});
export type UndoCounts = z.infer<typeof UndoCountsSchema>;

export const UndoOutcomeSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), restored: UndoCountsSchema }),
  z.strictObject({ ok: z.literal(false), conflicts: z.array(UndoConflictSchema).min(1).max(200) }),
]);
export type UndoOutcome = z.infer<typeof UndoOutcomeSchema>;
