import { z } from "zod";

/**
 * Typed agent changes (receipt entries) and the exact snapshots their inverses restore.
 *
 * A receipt stores `changes` as plain records, so every change below is also a valid legacy record. Version 2
 * changes carry `v: 2`; anything else is a legacy (version 1) change and keeps its old, untyped undo path.
 *
 * Every v2 change is a set of exact before/after states. Undo reads the current state, refuses with typed conflicts
 * when it no longer equals `after`, and otherwise writes `before` back in one transaction: the same IDs, order keys,
 * parts, notes, timestamps and authors. A state of `null` means "absent".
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

export const BoardRowSnapshotSchema = z.strictObject({
  // The store sets no length limit on titles or links, so snapshots take any stored value.
  id: rowId, slug: z.string().min(1), title: z.string(), description: nullableText, cover: nullableText,
  parentId: nullableText, isPrivate: z.boolean(), ord: z.number().int(),
  createdBy: rowId, createdAt: stamp, updatedAt: stamp,
});
export type BoardRowSnapshot = z.infer<typeof BoardRowSnapshotSchema>;

export const SaveRowSnapshotSchema = z.strictObject({
  id: rowId, boardId: rowId, itemId: rowId, part: nullableText, order: orderKey, note: nullableText,
  savedAt: stamp, createdBy: rowId,
});
export type SaveRowSnapshot = z.infer<typeof SaveRowSnapshotSchema>;

/**
 * The identity of one kit member, canvas pick or favorite row (@stash/data row-identity.ts): 32 lowercase hex
 * characters, new for each row put on its key, and given back with the row by undo and put-back. Two rows on the
 * same key are the same row only when their identities match; arrival numbers, contents and times never decide it.
 */
export const RowIdentitySchema = z.string().regex(/^[0-9a-f]{32}$/);

/**
 * `identity` (kit members and picks) is the row's identity when the change read it. Changes recorded before rows had
 * identities have none; undo then falls back to their arrival numbers.
 */
export const MembershipRowSnapshotSchema = z.strictObject({
  kitId: rowId, itemId: rowId, part: nullableText, role: z.string().min(1).max(100), order: orderKey, createdBy: rowId,
  identity: RowIdentitySchema.optional(),
});
export type MembershipRowSnapshot = z.infer<typeof MembershipRowSnapshotSchema>;

export const PickRowSnapshotSchema = z.strictObject({
  canvasId: rowId, itemId: rowId, part: nullableText, role: nullableText, ord: z.number().int(), createdAt: stamp,
  identity: RowIdentitySchema.optional(),
});
export type PickRowSnapshot = z.infer<typeof PickRowSnapshotSchema>;

/**
 * A user item row; `json` is the stored StashItem text, kept verbatim so a restore is byte-exact. It must read as a
 * JSON object naming this row's id and kind: a snapshot that is not this item is a corrupt change, never restored.
 * (@stash/data checks the whole item against StashItemSchema before an undo writes it.)
 */
export const ItemRowSnapshotSchema = z.strictObject({
  id: rowId, kind: z.string().min(1).max(60), json: z.string().min(2), createdBy: rowId, createdAt: stamp, updatedAt: stamp,
}).superRefine((row, ctx) => {
  let item: unknown;
  try { item = JSON.parse(row.json); } catch { ctx.addIssue({ code: "custom", path: ["json"], message: "item JSON cannot be read" }); return; }
  const o = item && typeof item === "object" && !Array.isArray(item) ? (item as { id?: unknown; kind?: unknown }) : null;
  if (!o || o.id !== row.id || o.kind !== row.kind) ctx.addIssue({ code: "custom", path: ["json"], message: "item JSON is not this row's item" });
});
export type ItemRowSnapshot = z.infer<typeof ItemRowSnapshotSchema>;

/** A toolbar chrome config row; `configJson` is the stored text, kept verbatim. */
export const ChromeRowSnapshotSchema = z.strictObject({
  scopeKey: z.string().min(1).max(120), configJson: z.string().min(2), updatedAt: stamp,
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
 * The arrival record (the workspace's change number when it arrived in its kit or on its canvas) that a kit member or
 * canvas pick undo puts back had when the change began; `afterSeq` null when it had none.
 */
const arrivalSeq = z.number().int().nonnegative().nullable();
export const RowArrivalSchema = z.discriminatedUnion("entity", [
  z.strictObject({ entity: z.literal("membership"), kitId: rowId, itemId: rowId, part: nullableText, afterSeq: arrivalSeq }),
  z.strictObject({ entity: z.literal("pick"), canvasId: rowId, itemId: rowId, part: nullableText, afterSeq: arrivalSeq }),
]);
export type RowArrival = z.infer<typeof RowArrivalSchema>;

/** A row's key moves, oldest first: each numbered once (the table keys them by number), in increasing order. */
const orderMoves = z.array(z.strictObject({ seq: z.number().int().nonnegative(), fromKey: orderKey, toKey: orderKey })).max(10_000)
  .refine((ms) => ms.every((m, i) => i === 0 || ms[i - 1]!.seq < m.seq), "key moves are numbered in increasing order, each number once");
const arrivalRecord = z.number().int().nonnegative().nullable();

/**
 * The order history (@stash/data order-history.ts) one save, kit member or canvas pick had right before an undo
 * changed it, kept on that undo's put-back: the key moves undos had recorded for the row (`seq`, off `fromKey` onto
 * `toKey`) and its arrival record (`arrival`, null for none). The row key is a save's id, a kit member's
 * `kitId\0itemId\0part` or a pick's `canvasId\0itemId\0part`.
 *
 * `after` is the same history right after the undo. The put-back's revert gives `moves` and `arrival` back only
 * while the row still has it (its moves numbered up to the put-back's `seq`, and its arrival record), and refuses
 * otherwise; moves numbered after the put-back are kept. An entry without `after` (recorded before it existed)
 * cannot be checked, so its put-back is refused.
 */
export const OrderHistorySchema = z.strictObject({
  entity: z.enum(["save", "membership", "pick"]),
  rowKey: z.string().min(1).max(4096),
  moves: orderMoves,
  arrival: arrivalRecord,
  after: z.strictObject({ moves: orderMoves, arrival: arrivalRecord }).optional(),
});
export type OrderHistory = z.infer<typeof OrderHistorySchema>;

/**
 * For a put-back: what already depended on an item or board its revert deletes, right after the undo it puts back
 * (tagged row keys such as `favorite:<userId>`, `item:<itemId>`, `save:<saveId>`, `board:<boardId>`). Its revert is
 * refused only for dependents added since.
 */
export const KnownDependentsSchema = z.strictObject({
  entity: z.enum(["item", "board"]),
  id: rowId,
  dependents: z.array(z.string().min(1).max(4096)).min(1).max(AGENT_CHANGE_ROWS_MAX * 2),
});
export type KnownDependents = z.infer<typeof KnownDependentsSchema>;

/** Id of the durable media hold a change takes on the uploads its rows reference (`mh_` + 32 hex). */
export const MediaHoldIdSchema = z.string().regex(/^mh_[0-9a-f]{32}$/);

/**
 * A change to user-store rows (boards, items, saves, memberships, picks, toolbar chrome).
 *
 * `mediaHoldId` names the media hold written in the same transaction as the change, when its rows reference
 * uploads. The hold keeps those bytes until the change is recorded on a receipt (which releases it), so media an
 * undo needs is never swept while the change is only in a run's memory or journal.
 *
 * `at` is when the change committed. A restored row never shares an order key with a row undo did not write, and
 * restored rows go before the rows that arrived on their board or kit since (told apart by `seq`; for a change
 * without one, a save saved after `at`).
 *
 * `missingItems` lists user items that rows undo would put back referenced while they did not exist when the change
 * committed (a save, cover or kit membership already pointing at a deleted item). Undo puts those references back
 * as they were instead of refusing them as gone.
 *
 * `missingBoards` lists boards that item rows undo would put back list in their `boards` while neither the store nor
 * the library held them when the change committed. Undo puts such a list back as it was, and refuses one that adds
 * back a board deleted since (whatever its id looks like); a board the item lists now as well is left as it is.
 *
 * `seq` numbers the change among its workspace's changes (a counter the store keeps, so it orders changes made in
 * the same millisecond too). Undo uses it to tell which saves, kit members and canvas picks arrived since, and which
 * of its own earlier order-key moves (a pick's `ord` too) came after this change. A kit member or pick the change
 * left that arrived at or past `seq` was removed and added again since: it is not the change's row, and undo leaves
 * it alone.
 *
 * `deletedCanvases` is present when undo would put canvas picks back: the canvases of those picks that were already
 * soft-deleted when the change committed, each with its deletion stamp and restore count (empty when none was). Undo
 * puts a pick back on a deleted canvas only when it is still that same deletion (same stamp, no restore since); a
 * canvas deleted since, even in the same millisecond, is refused. A change without it (recorded earlier) falls back to
 * comparing the deletion time with `at`.
 *
 * `arrivals` lists, for kit members and canvas picks undo would put back as they were (a row the change removed, or a
 * pick it removed and added again), the arrival record each had when the change began. Undo gives those rows that
 * record again (none for null), so a row whose key was added again since, and undone, does not read as newer than
 * the rows put back with it. A change without it leaves the records as they are.
 *
 * `orderHistory` marks a put-back (@stash/data revertAgentChangeWithPutBack): the change that undoes an undo. Its
 * revert writes its rows back as they are recorded (identities included) and gives each row listed here the order
 * history it had right before that undo (see OrderHistorySchema's `after`), so the undo history of earlier changes
 * survives the compensation. Rows the undo left alone are not listed. It then places the rows it wrote back as an
 * undo places restored rows, as of the put-back's `seq`: the rows there at that moment keep their order around them,
 * and rows that arrived since follow them, so a chain of put-backs keeps the order the person left and no tie is
 * left. A put-back's `arrivals` are those of the kit members and picks its revert would put back, as they were right
 * before the undo. A put-back's `seq` is taken right after the undo, so its revert reads a row a later undo or
 * put-back moved (re-keyed) as the row it recorded. A put-back without `seq` (recorded before it had one) is refused.
 * A change without `seq` or `orderHistory` (a put-back stored before `orderHistory` existed) is reverted as any
 * change is, and leaves every key move as it is.
 *
 * `knownDependents` (put-backs only) lists what already depended on each item and board the revert deletes when the
 * undo ran, so those do not refuse it. A favorite, kit member or pick is listed with its row identity, so one that was
 * removed and made again since counts as a new dependent.
 *
 * A put-back's `orderHistory` lists each row once, and every key move it lists (before and `after`) is numbered at or
 * below its `seq`: the history was read when the put-back was taken. A record that says otherwise is not a put-back
 * this store made, and its revert could not write that history back.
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
}).superRefine((c, ctx) => {
  if (!c.orderHistory) return;
  const seen = new Set<string>(), seq = c.seq;
  c.orderHistory.forEach((e, i) => {
    const row = `${e.entity}\u0000${e.rowKey}`;
    if (seen.has(row)) ctx.addIssue({ code: "custom", path: ["orderHistory", i], message: "a put-back's order history lists each row once" });
    seen.add(row);
    if (seq !== undefined && [...e.moves, ...(e.after?.moves ?? [])].some((m) => m.seq > seq)) {
      ctx.addIssue({ code: "custom", path: ["orderHistory", i], message: "a put-back's order history lists no key move numbered past the put-back itself" });
    }
  });
});
export type StoreAgentChange = z.infer<typeof StoreAgentChangeSchema>;

export const CANVAS_CHANGE_ACTIONS = ["remove_nodes"] as const;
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
