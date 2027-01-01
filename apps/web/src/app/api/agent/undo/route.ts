import { createHash } from "node:crypto";
import {
  isStoreAccessError, isStoreChangeEmpty, isUndoConflictError, putBackEvidenceProblem, readBoardRow, readBoardSaveRows, readCanvasPickRows, readChangeRows,
  ReceiptStore, revertAgentChange, revertAgentChangeWithPutBack,
  type Store,
} from "@stash/data";
import { createCanvasDoc, EXACT_RESTORES, SERVER } from "@stash/doc";
import {
  boardRowKey, chromeRowKey, itemRowKey, membershipRowKey, parseAgentChange, pickRowKey, saveRowKey, StoreAgentChangeSchema,
  type AgentReceipt, type RowDiffSet, type StoreAgentChange, type UndoConflict,
} from "@stash/schema";
import * as Y from "yjs";
import { z } from "zod";
import { apiRoute, badInput, notFound, parseQuery, scopedOptions, storeOf } from "@/lib/api-kit";
import { readAuthConfig } from "@/lib/auth/config";
import { requestContext, RequestScopeError } from "@/lib/auth/context";
import { readJson } from "@/library/server/http";
import {
  cancelCanvasRemoval, CancelBodySchema, CanvasUnavailableError, canvasRestoreGate, confirmCanvasRemoval, ConfirmBodySchema, isCanvasChange, previousRunReceipt,
  parseCanvasChanges, canvasConflict, planCanvasRestore, RECORD_BODY_MAX, RecordBodySchema, receiptCanvasGrant, recordCanvasRemoval, withGrantedCanvas,
  type CanvasGrant, type CanvasPlan, type ParsedCanvasChange,
} from "./canvas";
import { restoreTrashEntry, undoLegacyChange } from "./legacy";
import {
  ATTEMPT_RENEW_MS, beginUndoPending, EARLIER_ATTEMPTS_MAX, holdsUpdate, knowsAttempt, newAttemptId, ownedElsewhere, pendingOf, provesDelivery,
  readUndoPending, releaseAttempt, renewAttempt, samePending, sentClocks, type UndoPending,
} from "./pending";
import {
  KEPT_DOCUMENTS_MAX_BYTES, NOTHING_STORED, nodesShowingItems, scanStoredCanvas, StoredCanvasUnavailableError, storedCanvases, storedCanvasItemNodes, UnreadableNodeError,
  type BoundNode, type StoredScan,
} from "./stored-canvas";

export const dynamic = "force-dynamic";
const path = "/api/agent/undo";
const noStore = { "cache-control": "no-store" };

const ListQuerySchema = z.object({
  scope: z.string().trim().min(1).max(120).optional(),
  runId: z.string().trim().min(1).max(120).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  previous: z.literal("1").optional(),
});

const UndoBodySchema = z.strictObject({
  receiptId: z.string().trim().min(1).max(120).optional(),
  trashId: z.string().trim().min(1).max(120).optional(),
  runId: z.string().trim().min(1).max(120).optional(),
}).refine((v) => v.receiptId !== undefined || v.trashId !== undefined || v.runId !== undefined, {
  message: "give receiptId, trashId, or runId",
});
type UndoBody = z.infer<typeof UndoBodySchema>;

/** Every inverse refused or failed: the whole undo rolls back. Conflicts are typed refusals, errors are the rest. */
class UndoAbortedError extends Error {
  constructor(readonly errors: string[], readonly conflicts: UndoConflict[] = []) {
    super(errors[0] ?? conflicts[0]?.message ?? "No changes could be rolled back");
    this.name = "UndoAbortedError";
  }
}
class AlreadyUndone extends Error {
  constructor() { super("already undone"); this.name = "AlreadyUndone"; }
}
/**
 * Another undo of the same receipt holds it: in this process, or in any worker that owns its pending record's attempt
 * (pending.ts), or that began or moved the record since this one read it.
 */
class Busy extends Error {
  constructor() { super("this receipt is being undone already"); this.name = "Busy"; }
}
/** Thrown at the end of a dry run so the store transaction rolls back after every inverse has run. */
class DryRun extends Error {
  constructor(readonly restored: unknown[], readonly canvas: Record<string, unknown> | null = null) { super("dry run"); this.name = "DryRun"; }
}

/**
 * What an undo answer says happened; every undo answer carries one (a preview says preview: true instead).
 * - undone: both halves are done and the receipt is marked undone.
 * - already-undone: the receipt was undone before; nothing changed.
 * - refused: a typed conflict refused the undo; nothing changed and the receipt is whole.
 * - refused-pending: the store half stays undone, but the canvas changed before its restore arrived and refused it.
 *   pending: true. Fix the canvas (or undo the conflicting edit) and undo again to finish. Also the answer, with
 *   nothing changed, to a request naming a trash entry the undo under way did not restore.
 * - busy: the same receipt is being undone right now (by this process or another worker that owns its pending
 *   record's attempt), or another attempt took it over before this one's restore was confirmed; retryable.
 * - failed: an inverse failed; nothing changed.
 * - unavailable: the canvas could not be reached before anything changed; retryable, pending: false.
 * - pending: the store half is undone and the canvas restore was sent, but not confirmed. retryable, pending: true;
 *   undoing again resumes it without redoing the store half.
 * Only undone and already-undone leave the receipt marked undone.
 */
type Outcome = "undone" | "already-undone" | "refused" | "refused-pending" | "busy" | "failed" | "unavailable" | "pending";
const answer = (status: number, outcome: Outcome, body: Record<string, unknown>) => Response.json({ outcome, ...body }, { status, headers: noStore });

const alreadyUndone = (receiptId: string, extra: Record<string, unknown> = {}) =>
  answer(200, "already-undone", { ok: false, undone: false, alreadyUndone: true, summary: `Receipt ${receiptId} was already undone`, restored: [], ...extra });
const busy = (summary: string) =>
  answer(409, "busy", { ok: false, undone: false, retryable: true, error: "this receipt is being undone already", errors: ["this receipt is being undone already"], conflicts: [], summary, restored: [] });

/** Receipts whose canvas undo is between its store commit and the canvas's confirmation, in this process. */
const UNDOING = Symbol.for("stash.agent-undo.in-flight");
const undoing = (): Set<string> => ((globalThis as typeof globalThis & { [UNDOING]?: Set<string> })[UNDOING] ??= new Set());

const labelOf = (change: Record<string, unknown>) =>
  typeof change.action === "string" ? change.action : typeof change.trashId === "string" ? `trash:${change.trashId}` : "unknown";

/**
 * What the store half of an undo did: the restored rows, and how to put it back exactly (null: it cannot be, because
 * it has a legacy change or a trash restore). `putBack` holds typed changes, oldest first, whose revert writes back
 * each row exactly as it was right before this undo, read from the store (a save a person moved since the run is put
 * back where the person left it, not where the run did).
 */
interface DataOutcome { restored: unknown[]; putBack: PutBack | null }
/**
 * A put-back chain, where the rows it does not name sat right after the undo in the places it writes (takenPositions),
 * and the rows it names as the undo left them (rowsLeft).
 */
interface PutBack { changes: StoreAgentChange[]; taken: string; left: string }

/** Every row a typed store change names, exactly as the store holds it now (null: absent), in the change's own order. */
const rowsNow = readChangeRows;
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
/** A value as JSON with every object's keys in order, so two reads of the same rows give the same text. */
const canonical = (v: unknown) => JSON.stringify(v ?? null, (_k, x: unknown) => (isRecord(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
/**
 * Applies the store (non-canvas) inverses of a receipt, newest first. Call inside a store transaction: typed (v2)
 * changes revert exactly through @stash/data and refuse with typed conflicts, legacy (v1) changes keep their old
 * path, and any refusal or failure throws so the caller's transaction rolls the whole receipt back. A store half
 * that is already reverted is never reverted again here: a canvas undo records that it reverted it (pending.ts).
 */
function undoDataChanges(
  store: Store, receipts: ReceiptStore, changes: readonly Record<string, unknown>[], trashId?: string, createdScans?: ReadonlyMap<string, StoredScan | null>,
): DataOutcome {
  const out: unknown[] = [], errors: string[] = [], conflicts: UndoConflict[] = [], putBack: StoreAgentChange[] = [];
  let exact = true;
  if (trashId) {
    exact = false;
    try {
      const r = restoreTrashEntry(store, receipts, trashId);
      if (r) out.push(r);
      else errors.push(`trash entry ${trashId} not found`);
    } catch (e) {
      if (isUndoConflictError(e)) conflicts.push(...e.conflicts);
      else if (isStoreAccessError(e)) throw e;
      else errors.push(e instanceof Error ? e.message : `failed to restore trash ${trashId}`);
    }
  }
  for (const change of [...changes].reverse()) {
    const parsed = parseAgentChange(change);
    if (parsed.version === "invalid") {
      conflicts.push({ entity: "change", id: labelOf(change).slice(0, 400), code: "unsupported", message: `corrupt change: ${parsed.error}`.slice(0, 500) });
      continue;
    }
    if (parsed.version === 2) {
      if (parsed.change.kind !== "store") continue;
      try {
        // Lane 1's revert also returns the change that puts back exactly what it wrote: the rows the change named, each
        // from the row right after the undo back to the row right before it, every row with its identity and every save,
        // kit member and pick with the order change that placed it (`placedBy`), numbered after the undo (`seq`), and
        // `knownDependents`, the dependents its items and boards had already, tagged with their identities, so only newer
        // ones refuse it (#11 d48518e). It is stored whole (pending.ts), and one that lacks what lane 1's
        // putBackEvidenceProblem asks for is never replayed (putStoreHalfBack).
        const { counts, putBack: back } = revertAgentChangeWithPutBack(store, parsed.change);
        out.push({ action: parsed.change.action, restored: counts });
        // Reverted newest first, so put back oldest first; one that writes no row is left out (lane 1's emptiness test).
        if (!isStoreChangeEmpty(back)) putBack.unshift(back);
      } catch (e) {
        if (isUndoConflictError(e)) conflicts.push(...e.conflicts);
        else if (isStoreAccessError(e)) throw e;
        else errors.push(e instanceof Error ? e.message : `failed to undo ${parsed.change.action}`);
      }
      continue;
    }
    exact = false;
    try {
      const r = undoLegacyChange(store, receipts, change, createdScans);
      if (r !== null && r !== undefined) out.push(r);
      else errors.push(`could not undo ${labelOf(change)}`);
    } catch (e) {
      if (isUndoConflictError(e)) conflicts.push(...e.conflicts);
      // A created canvas that cannot be read as the sync server stored it: unavailable, the whole undo rolled back.
      else if (isStoreAccessError(e) || e instanceof CanvasUnavailableError) throw e;
      else errors.push(e instanceof Error ? e.message : `failed to undo ${labelOf(change)}`);
    }
  }
  if (errors.length > 0 || conflicts.length > 0) throw new UndoAbortedError(errors, conflicts.slice(0, 200));
  return { restored: out, putBack: exact ? { changes: putBack, taken: takenPositions(store, putBack), left: rowsLeft(store, putBack) } : null };
}

/**
 * Every row a put-back chain names, as the store holds it now, as one digest: each change's rows in its own order
 * (readChangeRows), every column, identity, order change and stamp included. Read right after the undo reverted the
 * whole store half, it is what the undo left; read again before a put-back, a row changed since in any way (edited,
 * moved, removed, made again, or put back by hand) gives another.
 */
function rowsLeft(store: Store, chain: readonly StoreAgentChange[]): string {
  return createHash("sha256").update(canonical(chain.map((c) => rowsNow(store, c)))).digest("base64url");
}

/** Each table's row identity (@stash/schema), so a row touched by several changes of one chain is checked once. */
const ROW_KEYS: { [K in keyof RowDiffSet]: (row: NonNullable<RowDiffSet[K][number]["before"]>) => string } = {
  boards: boardRowKey, items: itemRowKey, saves: saveRowKey, memberships: membershipRowKey, picks: pickRowKey, chromes: chromeRowKey,
};

/** The container a placed row sits in (a pick's canvas, a save's board, a member's kit) and its position there. */
const PLACED = {
  // Every board of the workspace shares one order (Store.createBoard gives a new one the next ord after all of them).
  boards: (r: NonNullable<RowDiffSet["boards"][number]["before"]>) => ({ container: "workspace", at: String(r.ord) }),
  picks: (r: NonNullable<RowDiffSet["picks"][number]["before"]>) => ({ container: r.canvasId, at: String(r.ord) }),
  saves: (r: NonNullable<RowDiffSet["saves"][number]["before"]>) => ({ container: r.boardId, at: r.order }),
  memberships: (r: NonNullable<RowDiffSet["memberships"][number]["before"]>) => ({ container: r.kitId, at: r.order }),
} as const;
/**
 * The rows a put-back chain does not name that sit in a position it writes back: among the workspace's boards when it
 * names a board, and in each canvas, board and kit its picks, saves and members are in, every row the chain does not
 * name whose position (a board's or pick's ord, a save's or member's order key) is one a named row ends at once the
 * chain is replayed (the `before` of the newest change naming it). As one digest. Right after the undo these are only ties older data already had. A row a person placed or moved
 * into such a position since would share it with the row put back, so a different digest refuses the put-back.
 */
function takenPositions(store: Store, chain: readonly StoreAgentChange[]): string {
  const tables = Object.keys(PLACED) as (keyof typeof PLACED)[];
  const named = new Set<string>(), ends = new Map<string, { table: keyof typeof PLACED; row: unknown }>();
  const containers = new Map(tables.map((t) => [t, new Set<string>()]));
  for (const change of chain) {
    for (const t of tables) {
      for (const d of change.rows[t] as readonly { before: unknown; after: unknown }[]) {
        const key = `${t}\u0000${(ROW_KEYS[t] as (row: unknown) => string)(d.after ?? d.before)}`;
        named.add(key);
        ends.set(key, { table: t, row: d.before });
        for (const r of [d.before, d.after]) if (r) containers.get(t)!.add((PLACED[t] as (row: unknown) => { container: string }) (r).container);
      }
    }
  }
  const held = new Set<string>();
  for (const { table, row } of ends.values()) if (row) { const p = (PLACED[table] as (row: unknown) => { container: string; at: string })(row); held.add(`${table}\u0000${p.container}\u0000${p.at}`); }
  const taken: string[] = [];
  const check = (table: keyof typeof PLACED, rows: readonly unknown[]) => {
    for (const row of rows) {
      const key = `${table}\u0000${(ROW_KEYS[table] as (row: unknown) => string)(row)}`, p = (PLACED[table] as (row: unknown) => { container: string; at: string })(row);
      if (!named.has(key) && held.has(`${table}\u0000${p.container}\u0000${p.at}`)) taken.push(`${key}\u0000${p.at}`);
    }
  };
  if (containers.get("boards")!.size > 0) check("boards", store.listBoards().map((b) => readBoardRow(store, b.id)).filter((r) => r !== null));
  for (const id of containers.get("picks")!) check("picks", readCanvasPickRows(store, id));
  for (const id of containers.get("saves")!) check("saves", readBoardSaveRows(store, id));
  for (const id of containers.get("memberships")!) check("memberships", store.listMemberships(id));
  return createHash("sha256").update(JSON.stringify(taken.sort())).digest("base64url");
}

/**
 * Puts a reverted all-typed store half back from its pending record's `putBack`, oldest change first, in one
 * savepoint of the caller's transaction, so the receipt is whole and undoable again. Every change of the chain is
 * checked before any is replayed: each row any of them names must still be exactly what the undo left there, identity,
 * order change, order key and stamps included (`left`, the digest rowsLeft took right after the undo reverted the whole
 * store half). A row a person changed since, even only moved, or put back by hand, refuses the whole put back: nothing
 * is written, this returns false, and the store half stays undone and pending. Reading the rows as the whole undo left
 * them means a row the chain moves through several states (a save moved, then deleted; a board renamed twice, or
 * restamped by a later revert, as a merge's restamps its target, which only the rename names) is judged by the one
 * state people could see, never by a state in between. The replay then runs only
 * the ordinary checks of revertAgentChange, which ignore stamps (each replayed step restamps the rows it writes) and
 * still refuse a save or sub-board added on a row it would delete. Rows end as they were right before the undo, with
 * fresh stamps.
 *
 * Nor is an item deleted under a canvas node that shows it: the canvas is not in the store, so lane 1's revert cannot
 * see such a node. When the chain would delete an item that a node shows (one a person placed since the undo brought
 * the item back, on this canvas or another, or a removed node someone restored), as `doc` holds it or as the sync
 * server stored any live canvas of the workspace, nothing is written and the node's item is named in `conflicts`.
 * `scans` are those stored canvases as read before the transaction (scanForPutBack), so it decodes only what was
 * stored since.
 */
function putStoreHalfBack(
  store: Store, putBack: readonly Record<string, unknown>[], taken: string | undefined, left: string | undefined, canvas: { doc: Y.Doc; canvasId: string }, scans?: PutBackScans,
): { ok: true } | { ok: false; conflicts: UndoConflict[] } {
  const no = (conflicts: UndoConflict[] = []) => ({ ok: false as const, conflicts });
  const typed: StoreAgentChange[] = [];
  for (const raw of putBack) {
    // A put-back that lacks what lane 1's revert needs to replay it exactly (an earlier build's, with order history, or
    // rows without identities or placedBy: putBackEvidenceProblem) cannot be replayed, so the store half stays undone,
    // and the answer says what it lacks. A record without the digests of the rows it left and the positions it found
    // taken (an earlier build's) is refused below, since no digest is undefined.
    const problem = putBackEvidenceProblem(raw);
    if (problem !== null) return no([evidenceMissing(problem)]);
    typed.push(StoreAgentChangeSchema.parse(raw));
  }
  try {
    return store.transaction(() => {
      // Every row the chain names, read before anything is written, as the undo left it.
      if (rowsLeft(store, typed) !== left) return no();
      // A row the chain does not name, placed or moved since into a position the chain writes back, would end tied with it.
      if (takenPositions(store, typed) !== taken) return no();
      const shown = itemsShownOnCanvases(store, itemsDeletedBy(typed), canvas, scans);
      if (shown.length > 0) return no(shown);
      for (const change of typed) revertAgentChange(store, change);
      return { ok: true as const };
    });
  } catch (e) {
    if (isUndoConflictError(e)) return no();
    throw e;
  }
}

/** A put-back record that cannot be replayed exactly, for what it lacks (putBackEvidenceProblem). */
const evidenceMissing = (problem: string): UndoConflict => ({
  entity: "change", id: "put-back", code: "unsupported",
  message: `the data changes cannot be put back exactly: ${problem}; nothing was put back`.slice(0, 500),
});

/** The items a put-back chain deletes: each was there right after the undo (the oldest change naming it) and the chain ends without it. */
function itemsDeletedBy(chain: readonly StoreAgentChange[]): Set<string> {
  const left = new Map<string, boolean>(), end = new Map<string, boolean>();
  for (const change of chain) {
    for (const d of change.rows.items) {
      const id = itemRowKey((d.after ?? d.before)!);
      if (!left.has(id)) left.set(id, d.after !== null);
      end.set(id, d.before !== null);
    }
  }
  return new Set([...left].filter(([id, there]) => there && !end.get(id)).map(([id]) => id));
}

/** The items undoing a receipt's typed store changes would delete: present after the run and absent before it. */
function itemsDeletedByUndo(changes: readonly Record<string, unknown>[]): Set<string> {
  const had = new Map<string, boolean>(), end = new Map<string, boolean>();
  for (const raw of changes) {
    const p = parseAgentChange(raw);
    if (p.version !== 2 || p.change.kind !== "store") continue;
    for (const d of p.change.rows.items) {
      const id = itemRowKey((d.after ?? d.before)!);
      had.set(id, d.after !== null);
      if (!end.has(id)) end.set(id, d.before !== null);
    }
  }
  return new Set([...had].filter(([id, after]) => after && !end.get(id)).map(([id]) => id));
}

/**
 * Every canvas that may hold a node, the undo's own first: each live canvas of the workspace and each canvas the sync
 * server stored a document for (`stored`), soft-deleted ones included, since restoring one brings its document back
 * as it was (review of #5 at 244d71b, WARN 1). The rest in order of their newest stored update, newest first.
 */
function canvasesToCheck(store: Store, canvasId: string | null, stored: ReadonlyMap<string, { lastSeq: number }>): { ids: string[]; live: ReadonlySet<string> } {
  const live = new Set((store.listCanvases() as { id: string }[]).map((c) => c.id));
  const newest = (id: string) => stored.get(id)?.lastSeq ?? 0;
  const others = [...new Set([...live, ...stored.keys()])].filter((id) => id !== canvasId).sort((a, b) => newest(b) - newest(a) || (a < b ? -1 : a > b ? 1 : 0));
  return { ids: canvasId === null ? others : [canvasId, ...others], live };
}

/**
 * Every node that binds one of these items (shows it, or sets its type in a font item: NODE_ITEM_BINDINGS), each as a
 * conflict on its item: on the undo's canvas, as the document read on this connection holds it and as the sync server
 * stored it, and on every other canvas of the workspace the server stored, live or soft-deleted (canvasesToCheck), as
 * the server stored it. The server stores each update it accepts inside a write transaction on the store database that
 * first reads again the items the update binds (#6), so read inside the caller's store transaction this holds until
 * that commits. A canvas that cannot be told (stored updates too large to read, or a node that is not a shared map) is
 * one conflict on that canvas.
 *
 * `scans` holds the stored canvases as read before the transaction (scanForPutBack / scanForItems): the transaction
 * reads every canvas's revision at once and reads again only the canvases stored to since (stored-canvas.ts), applying
 * what was appended to the document the scan kept. A node bound since the scan is named as such too.
 */
function itemsShownOnCanvases(
  store: Store, itemIds: ReadonlySet<string>, canvas: { doc: Y.Doc; canvasId: string; afterDoc?: Y.Doc } | null, scans?: PutBackScans, mode: "put-back" | "undo" = "put-back",
): UndoConflict[] {
  if (itemIds.size === 0) return [];
  const workspaceId = store.scope.workspaceId, revisions = storedCanvases(workspaceId);
  const { ids, live } = canvasesToCheck(store, canvas?.canvasId ?? null, revisions);
  const label = (canvasId: string) => (canvasId === canvas?.canvasId || live.has(canvasId) ? `canvas ${canvasId}` : `canvas ${canvasId} (deleted, and restorable with its nodes)`);
  const verb = mode === "undo" ? "undoing the run's changes" : "putting the run's changes back";
  const noneDone = mode === "undo" ? "nothing was undone" : "nothing was put back";
  const cannotTell = (canvasId: string, why: string): UndoConflict => ({
    entity: "change", id: `canvas:${canvasId}`.slice(0, 400), code: "changed",
    message: `${label(canvasId)} ${why}, so it cannot be told whether a node binds an item ${verb} would delete; ${noneDone}`.slice(0, 500),
  });
  const out: UndoConflict[] = [];
  for (const canvasId of ids) {
    let stored: { bound: BoundNode[]; since: string[] } | null, shown: BoundNode[];
    const removedBySameUndo = new Set<string>();
    try {
      stored = storedCanvasItemNodes(workspaceId, canvasId, itemIds, scans?.get(canvasId), revisions.get(canvasId) ?? NOTHING_STORED);
      if (canvas && canvasId === canvas.canvasId) {
        if (canvas.afterDoc) {
          shown = nodesShowingItems(canvas.afterDoc, itemIds);
          const remaining = new Set(shown.map((n) => `${n.binding}:${n.node}:${n.itemId}`));
          for (const n of nodesShowingItems(canvas.doc, itemIds)) {
            const k = `${n.binding}:${n.node}:${n.itemId}`;
            if (!remaining.has(k)) removedBySameUndo.add(k);
          }
        } else {
          shown = nodesShowingItems(canvas.doc, itemIds);
        }
      } else {
        shown = [];
      }
    } catch (e) {
      if (!(e instanceof UnreadableNodeError)) throw e;
      out.push(cannotTell(canvasId, `holds node ${e.node}, which is not a shared map`));
      continue;
    }
    if (stored === null) { out.push(cannotTell(canvasId, "holds more stored edits than an undo reads")); continue; }
    const seen = new Map<string, BoundNode>();
    for (const n of [...shown, ...stored.bound]) {
      if (removedBySameUndo.has(`${n.binding}:${n.node}:${n.itemId}`)) continue;
      if (!seen.has(`${n.binding}:${n.node}`)) seen.set(`${n.binding}:${n.node}`, n);
    }
    for (const { node, itemId, binding } of seen.values()) {
      out.push({
        entity: "item", id: itemId.slice(0, 400), code: "dependents_added",
        message: `node ${node} on ${label(canvasId)} ${binding === "fontItemId" ? "sets its type in font item" : "shows item"} ${itemId}, which ${verb} would delete; ${noneDone}`.slice(0, 500),
      });
    }
    for (const itemId of stored.since) {
      out.push({
        entity: "item", id: itemId.slice(0, 400), code: "dependents_added",
        message: `an edit stored on ${label(canvasId)} while this undo was checked binds item ${itemId}, which ${verb} would delete; ${noneDone}`.slice(0, 500),
      });
    }
  }
  return out.slice(0, 200);
}

/** The stored canvases a put-back or undo would check, read before the store transaction for the items it would delete, by canvas. */
type PutBackScans = ReadonlyMap<string, StoredScan | null>;

function scanForItems(store: Store, itemIds: ReadonlySet<string>, canvasId: string | null): PutBackScans | undefined {
  if (itemIds.size === 0) return undefined;
  const workspaceId = store.scope.workspaceId, budget = { bytes: KEPT_DOCUMENTS_MAX_BYTES };
  let revisions: ReadonlyMap<string, { lastSeq: number }>;
  try { revisions = storedCanvases(workspaceId); } catch { revisions = new Map(); }
  return new Map(canvasesToCheck(store, canvasId, revisions).ids.map((id) => [id, scanStoredCanvas(workspaceId, id, itemIds, budget)]));
}

/**
 * Reads, before the store transaction, every stored canvas a refused resume's put-back would check for the items it
 * would delete (itemsShownOnCanvases), so the transaction reads again only the canvases stored to since, and applies
 * what was appended to the documents kept here: the sync server waits at most 200 ms for that transaction's lock (#6).
 * The documents of the canvases stored to most recently are kept first, while their stored updates come to no more
 * than KEPT_DOCUMENTS_MAX_BYTES. Undefined when the chain deletes no item or cannot be read (the transaction refuses
 * it), and when the restore can be planned on this document now, since a put-back is then unlikely (a canvas the
 * transaction finds unread is read whole there).
 */
function scanForPutBack(store: Store, putBack: readonly Record<string, unknown>[], canvasId: string, likelyPutBack: () => boolean): PutBackScans | undefined {
  const typed: StoreAgentChange[] = [];
  for (const raw of putBack) {
    const parsed = StoreAgentChangeSchema.safeParse(raw);
    if (!parsed.success) return undefined;
    typed.push(parsed.data);
  }
  const itemIds = itemsDeletedBy(typed);
  if (itemIds.size === 0 || !likelyPutBack()) return undefined;
  return scanForItems(store, itemIds, canvasId);
}

function refusal(e: UndoAbortedError, summary: string, extra: Record<string, unknown> = {}): Response {
  const refused = e.conflicts.length > 0;
  return answer(refused ? 409 : 422, refused ? "refused" : "failed", { ok: false, undone: false, error: e.message, errors: e.errors, conflicts: e.conflicts, summary, restored: [], ...extra });
}
const previewOf = (summary: string, changeCount: number, e: UndoAbortedError | null, extra: Record<string, unknown> = {}) =>
  Response.json(
    { preview: true, ok: e === null, undoable: e === null, summary, changeCount, errors: e?.errors ?? [], conflicts: e?.conflicts ?? [], ...extra },
    { headers: noStore },
  );

function restoreTrashOnly(store: Store, receipts: ReceiptStore, trashId: string, preview: boolean): Response {
  try {
    const result = store.transaction(() => {
      const r = restoreTrashEntry(store, receipts, trashId);
      if (preview && r && !r.alreadyRestored) throw new DryRun([r]);
      return r;
    });
    if (!result) return notFound("unknown trash entry");
    if (result.alreadyRestored) {
      return answer(200, "already-undone", { ok: false, undone: false, alreadyRestored: true, summary: `Trash entry ${result.trashId} was already restored`, restored: result });
    }
    return answer(200, "undone", { ok: true, undone: true, summary: `Restored ${result.entityType} ${result.entityId}`, restored: result.restored ?? result });
  } catch (e) {
    if (e instanceof DryRun) return previewOf(`Restore trash entry ${trashId}`, 1, null);
    if (isStoreAccessError(e)) throw e;
    // A row that exists again and differs: refused with its conflict, the entry left to restore later.
    if (isUndoConflictError(e)) {
      const err = new UndoAbortedError([], e.conflicts);
      return preview ? previewOf(`Restore trash entry ${trashId}`, 1, err) : refusal(err, `Could not restore trash entry ${trashId}`);
    }
    const message = e instanceof Error ? e.message : `failed to restore trash ${trashId}`;
    if (preview) return previewOf(`Restore trash entry ${trashId}`, 1, new UndoAbortedError([message]));
    return answer(422, "failed", { ok: false, undone: false, error: message, errors: [message], conflicts: [], restored: null });
  }
}

async function undoReceipt(req: Request, store: Store, receipts: ReceiptStore, receipt: AgentReceipt, trashId: string | undefined, preview: boolean): Promise<Response> {
  const couldNot = `Could not undo: ${receipt.summary}`;
  if (receipt.changes.some(isCanvasChange)) return undoCanvasReceipt(req, store, receipts, receipt, trashId, preview);
  const created = await createdCanvasRefusal(req, store, receipt, preview, couldNot);
  if ("refused" in created) return created.refused;
  const deletedItems = itemsDeletedByUndo(receipt.changes);
  const deleteScans = scanForItems(store, deletedItems, null);
  try {
    const restored = store.transaction(() => {
      // Re-read inside the transaction, so a receipt is never undone twice.
      if (receipts.get(receipt.id)?.undoneAt != null) throw new AlreadyUndone();
      const shown = itemsShownOnCanvases(store, deletedItems, null, deleteScans, "undo");
      if (shown.length > 0) throw new UndoAbortedError([], shown);
      const out = undoDataChanges(store, receipts, receipt.changes, trashId, created.scans).restored;
      if (preview) throw new DryRun(out);
      receipts.markUndone(receipt.id);
      return out;
    });
    return answer(200, "undone", { ok: true, undone: true, summary: `Undid: ${receipt.summary}`, restored });
  } catch (e) {
    if (e instanceof DryRun) return previewOf(`Undo: ${receipt.summary}`, receipt.changes.length, null);
    if (e instanceof AlreadyUndone) return alreadyUndone(receipt.id);
    if (e instanceof CanvasUnavailableError) return unavailable(preview, couldNot, receipt.changes.length, e.canvasId ?? receipt.id, e);
    if (!(e instanceof UndoAbortedError)) throw e;
    return preview ? previewOf(couldNot, receipt.changes.length, e) : refusal(e, couldNot);
  }
}

/** One canvas undo: the receipt, its two halves, and how to reach its canvas. */
interface CanvasUndo {
  store: Store; receipts: ReceiptStore; receipt: AgentReceipt; trashId: string | undefined; preview: boolean;
  canvasId: string; changes: ParsedCanvasChange[]; dataChanges: Record<string, unknown>[]; grant: () => CanvasGrant; couldNot: string;
  /** This request's own attempt id (pending.ts): the pending records it writes are owned by it until the request ends. */
  attempt: string;
  /** A first undo's created canvases, as the sync server stored them before its store transaction (createdCanvasCheck). */
  createdScans?: ReadonlyMap<string, StoredScan | null>;
}
/** A fresh canvas undo whose store transaction committed: what it reverted, its plan, and its pending record. */
interface Committed { data: DataOutcome; plan: CanvasPlan & { ok: true }; pending: UndoPending | null }
const planSummary = (canvasId: string, plan: CanvasPlan & { ok: true }) =>
  ({ canvasId, restored: plan.restored, reparented: plan.reparented, alreadyRestored: plan.alreadyRestored, notApplied: plan.notApplied.slice(0, 2000), ...(plan.skipped.length ? { skipped: plan.skipped } : {}) });
const pendingSummary = (p: UndoPending, canvasId: string) => ({
  canvasId, restored: p.restored, reparented: p.reparented, alreadyRestored: 0,
  ...(p.kept ? { skipped: p.kept.map((id) => canvasConflict("member-changed", id, "changed since the agent wrote it, so it was kept")) } : {}),
});
const undoneAnswer = (u: CanvasUndo, restored: unknown[], canvas: Record<string, unknown>) => {
  const skipped = (canvas.skipped as UndoConflict[] | undefined) ?? [];
  const summary = skipped.length ? `Partly undid: ${u.receipt.summary} (kept what changed since on ${new Set(skipped.map((s) => s.id)).size} node(s))` : `Undid: ${u.receipt.summary}`;
  return answer(200, "undone", { ok: true, undone: true, summary, restored, canvas, ...(skipped.length ? { partial: true, conflicts: skipped } : {}) });
};

/**
 * A receipt with canvas changes. Its undo either finishes whole or stays resumable; it is never marked undone half
 * way. A receipt with a pending record (pending.ts) resumes; any other undo starts fresh (see freshUndo).
 */
async function undoCanvasReceipt(req: Request, store: Store, receipts: ReceiptStore, receipt: AgentReceipt, trashId: string | undefined, preview: boolean): Promise<Response> {
  const couldNot = `Could not undo: ${receipt.summary}`, count = receipt.changes.length;
  const parsed = parseCanvasChanges(receipt.changes.filter(isCanvasChange));
  if (!parsed.ok) {
    const e = new UndoAbortedError([], parsed.conflicts);
    return preview ? previewOf(couldNot, count, e) : refusal(e, couldNot);
  }
  const lifecycle = canvasLifecycleConflict(receipts, receipt.changes.filter((c) => !isCanvasChange(c)), trashId, parsed.canvasId);
  if (lifecycle) {
    const e = new UndoAbortedError([], [lifecycle]);
    return preview ? previewOf(couldNot, count, e) : refusal(e, couldNot, { canvasRestoreSent: false });
  }
  // A request that can get no grant still reads the receipt's pending record first (receiptCanvasGrant refuses only when
  // the grant is asked for): a first undo is then unavailable with nothing undone, and a resume answers that its data
  // changes are undone and its restore is not finished.
  const grant = receiptCanvasGrant(req, parsed.canvasId);
  const u: CanvasUndo = {
    store, receipts, receipt, trashId, preview, couldNot, grant, attempt: newAttemptId(),
    canvasId: parsed.canvasId, changes: parsed.changes, dataChanges: receipt.changes.filter((c) => !isCanvasChange(c)),
  };
  const inFlight = undoing();
  if (!preview && inFlight.has(receipt.id)) return busy(couldNot);
  if (!preview) inFlight.add(receipt.id);
  // While this request runs, it renews its attempt once the record names it (renewAttempt does nothing before then).
  const beat = preview ? null : setInterval(() => renewAttempt(store, receipts, receipt.id, u.attempt), ATTEMPT_RENEW_MS);
  beat?.unref?.();
  try {
    const pending = readUndoPending(receipts, receipt.id);
    // Another worker (another process, which this process's set does not see) is sending this undo's restore: busy,
    // nothing read from the canvas or written, until its request ends or its attempt runs out.
    if (pending && !preview && ownedElsewhere(pending, u.attempt)) return busy(couldNot);
    if (pending) {
      // A resume finishes the undo it began, whose store half (and the trash entry it named, if any) is reverted
      // already. A trash entry that undo did not restore is neither restored now nor passed over: refused, nothing written.
      if (trashId !== undefined && pending.trashId !== trashId) return otherTrash(u, pending, trashId);
      return await resumeUndo(u, pending, null);
    }
    // A first undo only: a resumed one reverted its store half (and any canvas create in it) already.
    const created = await createdCanvasRefusal(req, store, receipt, preview, couldNot);
    if ("refused" in created) return created.refused;
    u.createdScans = created.scans;
    return await freshUndo(u);
  } finally {
    if (beat) clearInterval(beat);
    if (!preview) { inFlight.delete(receipt.id); releaseAttempt(store, receipts, receipt.id, u.attempt); }
  }
}

/**
 * Marks the receipt undone once the canvas confirmed the restore update ending at `clocks`, only while the store half
 * is still the one this undo reverted: its pending record still lists that update (as current or earlier). A record
 * another request replaced since keeps the update among its earlier ones, so the confirmation still finishes it. A
 * record that is gone (another request put the store half back) or no longer lists it is left alone: the answer is
 * busy, and the next undo reads the canvas afresh.
 */
function finishConfirmed(u: CanvasUndo, clocks: Record<string, number>): "undone" | "superseded" {
  return u.store.transaction(() => {
    if (u.receipts.get(u.receipt.id)?.undoneAt != null) return "undone";
    const now = readUndoPending(u.receipts, u.receipt.id);
    if (!now || !knowsAttempt(now, clocks)) return "superseded";
    u.receipts.markUndone(u.receipt.id);
    return "undone";
  });
}
const superseded = (u: CanvasUndo) => answer(409, "busy", {
  ok: false, undone: false, retryable: true, summary: u.couldNot, restored: [], conflicts: [],
  error: "The canvas confirmed this restore after another undo attempt had taken this receipt over, so nothing was marked. Undo again to finish.",
  errors: ["this receipt was taken over by another undo attempt"],
});

/**
 * A receipt that both removed nodes from a canvas and deleted or created that same canvas cannot be undone whole: the
 * canvas half needs the canvas's sync access, which its delete ended for good (a restored canvas does not get it back),
 * and undoing its create would take the canvas away under the nodes. Refused up front, before anything is written.
 */
function canvasLifecycleConflict(receipts: ReceiptStore, dataChanges: readonly Record<string, unknown>[], trashId: string | undefined, canvasId: string): UndoConflict | null {
  const trashedCanvas = (id: unknown) => {
    if (typeof id !== "string") return false;
    const t = receipts.getTrash(id);
    return t?.entityType === "canvas" && t.entityId === canvasId;
  };
  const hit = trashedCanvas(trashId) || dataChanges.some((c) =>
    ((c.action === "delete_canvas" || c.action === "create_canvas") && c.canvasId === canvasId) || trashedCanvas(c.trashId));
  return hit
    ? { entity: "change", id: `canvas:${canvasId}`.slice(0, 400), code: "unsupported", message: `this run removed nodes from canvas ${canvasId} and also deleted or created that canvas; the two cannot be undone together, so nothing was changed`.slice(0, 500) }
    : null;
}

/**
 * Undoing an agent's canvas create moves the canvas to the trash (legacy.ts), so each canvas a receipt created and that
 * is still live must hold no node: the store cannot tell the run's nodes from a person's, so a canvas with any is
 * refused (dependents_added) rather than taken away under them. Its document is read as the sync server holds it,
 * before anything is written; a canvas that cannot be read refuses the undo as unavailable, with nothing written. Its
 * stored updates are read here too (`scans`, each document kept), so the store transaction that counts them again
 * before the delete applies only the updates stored since (legacy.ts undoCanvasCreate).
 */
type CreatedCanvasCheck = { conflicts: UndoConflict[]; scans: ReadonlyMap<string, StoredScan | null> } | { unavailable: CanvasUnavailableError; canvasId: string };
async function createdCanvasCheck(req: Request, store: Store, dataChanges: readonly Record<string, unknown>[]): Promise<CreatedCanvasCheck> {
  const live = new Set(store.listCanvasSummaries().map((c) => c.id));
  const ids = [...new Set(dataChanges.flatMap((c) => {
    const p = parseAgentChange(c);
    return p.version === 1 && c.action === "create_canvas" && typeof c.canvasId === "string" && live.has(c.canvasId) ? [c.canvasId] : [];
  }))];
  const conflicts: UndoConflict[] = [], scans = new Map<string, StoredScan | null>(), budget = { bytes: KEPT_DOCUMENTS_MAX_BYTES };
  for (const canvasId of ids) {
    let nodes: number;
    try {
      nodes = await withGrantedCanvas(receiptCanvasGrant(req, canvasId), (doc) => doc.getMap("artboards").size + doc.getMap("sections").size);
    } catch (e) {
      if (!(e instanceof CanvasUnavailableError)) throw e;
      return { unavailable: new CanvasUnavailableError(e.code, `canvas ${canvasId} could not be read to check that it is empty (${e.message})`), canvasId };
    }
    if (nodes > 0) {
      conflicts.push({
        entity: "change", id: `canvas:${canvasId}`.slice(0, 400), code: "dependents_added",
        message: `canvas ${canvasId} holds ${nodes} node${nodes === 1 ? "" : "s"}, and the run's own cannot be told from a person's, so its creation is not undone`.slice(0, 500),
      });
    } else scans.set(canvasId, scanStoredCanvas(store.scope.workspaceId, canvasId, new Set(), budget));
  }
  return { conflicts, scans };
}
/** The answer when a receipt's created canvases refuse its undo, or the stored canvases read for its store transaction. */
async function createdCanvasRefusal(
  req: Request, store: Store, receipt: AgentReceipt, preview: boolean, couldNot: string,
): Promise<{ refused: Response } | { scans: ReadonlyMap<string, StoredScan | null> }> {
  const check = await createdCanvasCheck(req, store, receipt.changes.filter((c) => !isCanvasChange(c)));
  if ("unavailable" in check) return { refused: unavailable(preview, couldNot, receipt.changes.length, check.canvasId, check.unavailable) };
  if (check.conflicts.length === 0) return { scans: check.scans };
  const e = new UndoAbortedError([], check.conflicts);
  return { refused: preview ? previewOf(couldNot, receipt.changes.length, e) : refusal(e, couldNot) };
}

/** The canvas could not be reached (or no grant exists) before anything changed: nothing was undone. */
function unavailable(preview: boolean, couldNot: string, count: number, canvasId: string, e: CanvasUnavailableError): Response {
  const said = `${e.message}; nothing was undone`;
  const err = new UndoAbortedError([said], [{ entity: "change", id: canvasId, code: "unsupported", message: `${e.code}: ${said}`.slice(0, 500) }]);
  if (preview) return previewOf(couldNot, count, err);
  if (e.code === "canvas-grant-unavailable") return refusal(err, couldNot, { canvasRestoreSent: false });
  return answer(503, "unavailable", {
    ok: false, undone: false, retryable: true, pending: false, canvasRestoreSent: false,
    error: said, errors: err.errors, conflicts: [], summary: couldNot, restored: [],
  });
}

/**
 * A first undo. Everything that can refuse runs in one synchronous turn on the synced canvas, inside one store
 * transaction: the store half is reverted first (so items the run deleted are back for the nodes that show them),
 * then the canvas half is planned on a scratch copy against that store. A conflict on either side rolls the
 * transaction back with nothing written anywhere. Otherwise the same transaction records the pending undo with the
 * clocks of the one canvas update, commits, and the update is applied in the same turn, so no store edit can land
 * between the two. The receipt is marked undone once the sync server confirms the update; when it does not, the
 * undo resumes once on a fresh connection.
 */
async function freshUndo(u: CanvasUndo): Promise<Response> {
  const { store, receipts, receipt } = u, count = receipt.changes.length;
  // Assigned inside the canvas callback, so kept on an object the type checker does not narrow.
  const at: { done: Committed | null } = { done: null };
  const deletedItems = itemsDeletedByUndo(u.dataChanges);
  const deleteScans = scanForItems(store, deletedItems, u.canvasId);
  try {
    await withGrantedCanvas(u.grant, (doc) => {
      const done = at.done = store.transaction((): Committed => {
        if (receipts.get(receipt.id)?.undoneAt != null) throw new AlreadyUndone();
        if (readUndoPending(receipts, receipt.id)) throw new Busy();
        const data = undoDataChanges(store, receipts, u.dataChanges, u.trashId, u.createdScans);
        const plan = planCanvasRestore(doc, u.changes, canvasRestoreGate(store, u.canvasId));
        if (!plan.ok) throw new UndoAbortedError([], plan.conflicts);
        if (deletedItems.size > 0) {
          let afterDoc: Y.Doc | undefined;
          if (plan.update) {
            afterDoc = createCanvasDoc();
            Y.applyUpdate(afterDoc, Y.encodeStateAsUpdate(doc));
            Y.applyUpdate(afterDoc, plan.update, SERVER);
          }
          try {
            const shown = itemsShownOnCanvases(store, deletedItems, { doc, afterDoc, canvasId: u.canvasId }, deleteScans, "undo");
            if (shown.length > 0) throw new UndoAbortedError([], shown);
          } finally { afterDoc?.destroy(); }
        }
        if (plan.update && !provesDelivery(plan.update)) throw new UndoAbortedError([], [unprovable(u.canvasId)]);
        if (u.preview) throw new DryRun(data.restored, planSummary(u.canvasId, plan));
        const pending = plan.update ? pendingOf(u.canvasId, plan.update, plan.restored, plan.reparented, data.putBack, u.trashId, { id: u.attempt, earlier: [] }, plan.skipped.map((s) => s.id)) : null;
        if (pending) beginUndoPending(receipts, receipt.id, pending);
        else receipts.markUndone(receipt.id);
        return { data, plan, pending };
      });
      if (done.plan.update) Y.applyUpdate(doc, done.plan.update, SERVER);
    }, RESTORE);
  } catch (e) {
    if (e instanceof DryRun) return previewOf(`Undo: ${receipt.summary}`, count, null, { canvas: e.canvas });
    if (e instanceof AlreadyUndone) return alreadyUndone(receipt.id);
    if (e instanceof Busy) return busy(u.couldNot);
    if (e instanceof UndoAbortedError) return u.preview ? previewOf(u.couldNot, count, e) : refusal(e, u.couldNot);
    const done = at.done;
    if (!done) { if (e instanceof CanvasUnavailableError) return unavailable(u.preview, u.couldNot, count, e.canvasId ?? u.canvasId, e); throw e; }
    // Nothing was sent: the receipt was marked in the transaction that committed.
    if (!done.pending) return undoneAnswer(u, done.data.restored, planSummary(u.canvasId, done.plan));
    // The store half and its pending record committed; the update may or may not have reached the server. Anything
    // but a lost connection keeps the pending record for a later undo to resume.
    if (!(e instanceof CanvasUnavailableError)) throw e;
    return resumeUndo(u, done.pending, done);
  }
  const done = at.done;
  if (!done) throw new Error("canvas undo did not run");
  if (done.pending && finishConfirmed(u, done.pending.update) === "superseded") return superseded(u);
  return undoneAnswer(u, done.data.restored, planSummary(u.canvasId, done.plan));
}

/**
 * How every connection that may send a restore opens the canvas (first send and every resume): the sync server checks
 * the restore against the state it was planned on (canvas-peer.ts) and refuses it, storing nothing, when another peer
 * restored or removed one of its nodes, or changed a frame or group it goes back into, before it arrived. A refused
 * restore is an undelivered one: its clocks are absent there, so the resume plans it again on the canvas as it is.
 */
const RESTORE = { exact: EXACT_RESTORES } as const;

/** A restore update whose clocks could prove nothing on a later copy is never sent (there is no such update in practice). */
const unprovable = (canvasId: string): UndoConflict => ({
  entity: "change", id: `canvas:${canvasId}`.slice(0, 400), code: "unsupported",
  message: "the canvas restore carries no clocks to tell later whether it arrived, so it is not sent; nothing more was undone",
});
/** A record that already keeps the clocks of as many earlier attempts as it may: no further one is sent. */
const tooManyAttempts = (receiptId: string): UndoConflict => ({
  entity: "receipt", id: receiptId.slice(0, 400), code: "unsupported",
  message: `this undo's canvas restore was sent ${EARLIER_ATTEMPTS_MAX + 1} times without a confirmation; it is not sent again, and the data changes stay undone`.slice(0, 500),
});
/** The pending record cannot be read, so whether its restore arrived cannot be told. */
const undeliverable = (receiptId: string): UndoConflict => ({
  entity: "receipt", id: receiptId.slice(0, 400), code: "unsupported",
  message: "this undo's pending record cannot be read here, so whether its canvas restore arrived cannot be told, and sending it again could bring back nodes removed since; nothing was changed".slice(0, 500),
});

/** What a resumed undo did, decided in one transaction on a freshly synced canvas. */
type ResumeStep =
  | { kind: "delivered" }
  | { kind: "nothing"; plan: CanvasPlan & { ok: true } }
  | { kind: "apply"; plan: CanvasPlan & { ok: true; update: Uint8Array }; pending: UndoPending }
  | { kind: "put-back"; conflicts: UndoConflict[] }
  | { kind: "refused-pending"; conflicts: UndoConflict[]; why: RefusedWhy };
/**
 * Why a resume left the store half undone and sent nothing (review of #5 at 244d71b, WARN 4): the canvas changed and
 * the data changes cannot be put back (`canvas`: a fix to the canvas lets a later undo finish), the restore was sent
 * as many times as a record keeps (`attempts`: no later undo sends it), or its record or update cannot prove whether it
 * arrived (`record`, `unprovable`: sent never again).
 */
type RefusedWhy = "canvas" | "attempts" | "record" | "unprovable";

/**
 * Resumes an undo whose store half is reverted (its pending record says so) and whose canvas restore was never
 * confirmed. Only a request that owns the record, or finds no other owner (pending.ts attempt: another worker's
 * request still running, whose update may still arrive, makes this busy), resumes it. It opens a fresh connection, so
 * the document is what the sync server holds:
 * - When it holds any update this undo sent (every clock of it: the record's own or an earlier attempt's), the restore
 *   was delivered: the receipt is marked undone and whatever people did to those nodes since stays as it is.
 * - Otherwise none of them arrived, and none can any more: each was sent by a request that has ended. It is planned
 *   again on this document against the current store, so a canvas edit made meanwhile is checked, never overwritten
 *   by an old update. A clean plan is sent (its clocks become the record's, the old ones kept as earlier). A refusal
 *   puts an exact (all typed) store half back, so the receipt is whole and refused; a store half that cannot be put
 *   back (a row changed since, a position taken, an item a canvas node shows) stays undone and pending
 *   (refused-pending).
 * - When the canvas cannot be reached or does not confirm, nothing more changes and the answer is pending.
 * `first` is the fresh attempt this resumes in the same request, if any.
 */
async function resumeUndo(u: CanvasUndo, pending: UndoPending, first: Committed | null): Promise<Response> {
  const { store, receipts, receipt } = u, count = receipt.changes.length;
  const st: { step: ResumeStep | null } = { step: null };
  try {
    await withGrantedCanvas(u.grant, (doc) => {
      // Any update this undo sent may be the one that arrived: an attempt another request replaced included.
      const delivered = sentClocks(pending).some((clocks) => holdsUpdate(doc, clocks));
      // What a put-back would check on the stored canvases, read now, outside the store transaction (scanForPutBack).
      const scans = delivered || u.preview || !pending.exact || !pending.putBack ? undefined
        : scanForPutBack(store, pending.putBack, u.canvasId, () => !planCanvasRestore(doc, u.changes, canvasRestoreGate(store, u.canvasId)).ok);
      const step = st.step = store.transaction((): ResumeStep => {
        if (receipts.get(receipt.id)?.undoneAt != null) throw new AlreadyUndone();
        const now = readUndoPending(receipts, receipt.id);
        // The record this request read (undoCanvasReceipt, or its own first attempt), unchanged but for this request's
        // own renewals: owned by no other request when it was read, and another request that took it over, renewed it
        // or wrote it since changed it, so this is busy. A lapsed attempt is never renewed, so an unchanged record that
        // another request's lapsed attempt named is still not that request's.
        if (!now || !samePending(now, pending, u.attempt)) throw new Busy();
        if (delivered) {
          if (u.preview) throw new DryRun([], { ...pendingSummary(pending, u.canvasId), delivered: true });
          receipts.markUndone(receipt.id);
          return { kind: "delivered" };
        }
        const plan = planCanvasRestore(doc, u.changes, canvasRestoreGate(store, u.canvasId));
        // A record this server cannot read holds no clocks to prove anything with: its restore may have arrived and a
        // person removed or changed those nodes since, so it is never sent again. Only a canvas that already holds
        // everything the restore would put back finishes; any other is refused with the record left as it is.
        if (plan.ok && plan.update && pending.unreadable !== undefined) {
          const conflicts = [undeliverable(receipt.id)];
          if (u.preview) throw new UndoAbortedError([], conflicts);
          return { kind: "refused-pending", conflicts, why: "record" };
        }
        if (plan.ok && plan.update && !provesDelivery(plan.update)) {
          if (u.preview) throw new UndoAbortedError([], [unprovable(u.canvasId)]);
          return { kind: "refused-pending", conflicts: [unprovable(u.canvasId)], why: "unprovable" };
        }
        // The update this record names may still arrive later than a new one (another request's, whose request ended):
        // its clocks are kept, so whichever arrives proves the restore. One attempt past the most a record keeps is
        // refused rather than forgetting one, and the preview says so.
        const earlier = pending.unreadable === undefined ? [...(pending.earlier ?? []), pending.update] : [];
        const full = plan.ok && plan.update !== null && earlier.length > EARLIER_ATTEMPTS_MAX;
        if (u.preview) throw full ? new UndoAbortedError([], [tooManyAttempts(receipt.id)]) : plan.ok ? new DryRun([], planSummary(u.canvasId, plan)) : new UndoAbortedError([], plan.conflicts);
        if (plan.ok) {
          if (!plan.update) { receipts.markUndone(receipt.id); return { kind: "nothing", plan }; }
          if (full) return { kind: "refused-pending", conflicts: [tooManyAttempts(receipt.id)], why: "attempts" };
          const kept = pending.exact && pending.putBack && pending.putBackTaken !== undefined && pending.putBackLeft !== undefined
            ? { changes: pending.putBack, taken: pending.putBackTaken, left: pending.putBackLeft } : null;
          const next = pendingOf(u.canvasId, plan.update, plan.restored, plan.reparented, kept, pending.trashId, { id: u.attempt, earlier }, plan.skipped.map((s) => s.id));
          beginUndoPending(receipts, receipt.id, next);
          return { kind: "apply", plan: { ...plan, update: plan.update }, pending: next };
        }
        if (pending.exact && pending.putBack) {
          const back = putStoreHalfBack(store, pending.putBack, pending.putBackTaken, pending.putBackLeft, { doc, canvasId: u.canvasId }, scans);
          if (back.ok) {
            receipts.clearUndo(receipt.id);
            return { kind: "put-back", conflicts: plan.conflicts };
          }
          return { kind: "refused-pending", conflicts: [...plan.conflicts, ...back.conflicts], why: "canvas" };
        }
        // A store half with legacy changes or a trash restore in it has no put-back.
        return { kind: "refused-pending", conflicts: [...plan.conflicts, noPutBack], why: "canvas" };
      });
      if (step.kind === "apply") Y.applyUpdate(doc, step.plan.update, SERVER);
    }, RESTORE);
  } catch (e) {
    const resuming = { pending: true };
    if (e instanceof DryRun) return previewOf(`Finish undo: ${receipt.summary}`, count, null, { ...resuming, canvas: e.canvas });
    if (e instanceof UndoAbortedError && u.preview) return previewOf(u.couldNot, count, e, resuming);
    if (e instanceof AlreadyUndone) return alreadyUndone(receipt.id);
    if (e instanceof Busy) return busy(u.couldNot);
    if (!(e instanceof CanvasUnavailableError)) throw e;
    const step = st.step;
    // Only an applied update waits for the server; every other step committed whole before the connection failed.
    if (!step || step.kind === "apply") return lostCanvas(u, step?.kind === "apply" ? step.pending : pending, first, e);
  }
  const step = st.step;
  if (!step) throw new Error("canvas undo did not resume");
  const restored = first?.data.restored ?? [];
  switch (step.kind) {
    case "delivered":
      return undoneAnswer(u, restored, { ...(first ? planSummary(u.canvasId, first.plan) : pendingSummary(pending, u.canvasId)), resumed: true, redelivered: false });
    case "nothing":
      return undoneAnswer(u, restored, { ...planSummary(u.canvasId, step.plan), resumed: true, redelivered: false });
    case "apply":
      if (finishConfirmed(u, step.pending.update) === "superseded") return superseded(u);
      return undoneAnswer(u, restored, { ...planSummary(u.canvasId, step.plan), resumed: true, redelivered: true });
    case "put-back":
      return answer(409, "refused", {
        ok: false, undone: false, pending: false, summary: u.couldNot, restored: [], conflicts: step.conflicts, errors: [],
        error: "The canvas changed before the restore reached it, so the data changes were put back; nothing is undone.",
      });
    case "refused-pending":
      return answer(409, "refused-pending", {
        ok: false, undone: false, pending: true, retryable: false, summary: u.couldNot, restored, conflicts: step.conflicts, errors: [],
        unconfirmedNodeIds: [...pending.restored, ...pending.reparented], canvas: pendingSummary(pending, u.canvasId),
        error: refusedPendingError(step.why, step.conflicts),
      });
  }
}

/** A store half that has no put-back: it holds legacy changes or a trash restore. */
const noPutBack: UndoConflict = {
  entity: "change", id: "put-back", code: "unsupported",
  message: "the data changes include some recorded without the state they left (or a trash restore), so they cannot be put back exactly; nothing was put back",
};

/** What a refused-pending answer tells the person, by why the resume sent nothing (RefusedWhy). The data changes stay undone in every case. */
function refusedPendingError(why: RefusedWhy, conflicts: readonly UndoConflict[]): string {
  const lacks = conflicts.some((c) => c.id === "put-back" && c.code === "unsupported");
  switch (why) {
    case "attempts":
      return `The data changes are undone, but this undo's canvas restore was sent ${EARLIER_ATTEMPTS_MAX + 1} times without a confirmation, so it is not sent again: undoing again will not finish it. The data changes stay undone; redo the canvas edits by hand if they are needed.`;
    case "record":
      return "The data changes are undone, but this undo's record cannot be read by this version, so whether its canvas restore arrived cannot be told and it is not sent again. The data changes stay undone.";
    case "unprovable":
      return "The data changes are undone, but the canvas restore carries no clocks to tell later whether it arrived, so it is not sent. The data changes stay undone.";
    case "canvas":
      return lacks
        ? "The data changes are undone, but the canvas changed before its restore arrived, and this undo's record lacks what is needed to put them back exactly (see conflicts). Fix the canvas and undo again to finish."
        : "The data changes are undone, but the canvas changed before its restore arrived and they cannot be put back exactly. Fix the canvas and undo again to finish.";
  }
}

/**
 * The canvas could not be reached, or did not confirm the restore, while resuming (review of #5 at 244d71b, WARN 3).
 * While this request waited, its attempt may have lapsed and another request taken the receipt over and finished it,
 * or put its data changes back: so the answer is read afresh. Finished: undone. Put back (no record, not undone): the
 * other attempt ended it. Another attempt's record: busy. Still this request's record: pending.
 */
function lostCanvas(u: CanvasUndo, ours: UndoPending, first: Committed | null, e: CanvasUnavailableError): Response {
  let undone: boolean, now: UndoPending | null;
  try {
    undone = u.receipts.get(u.receipt.id)?.undoneAt != null;
    now = readUndoPending(u.receipts, u.receipt.id);
  } catch { return pendingAnswer(u, ours, first, e); }
  if (undone) {
    return undoneAnswer(u, first?.data.restored ?? [], { ...pendingSummary(ours, u.canvasId), resumed: true, finishedByAnotherAttempt: true });
  }
  if (now === null) {
    return answer(409, "busy", {
      ok: false, undone: false, pending: false, retryable: true, summary: u.couldNot, restored: [], conflicts: [],
      error: "Another undo attempt took this receipt over while this one waited for the canvas, and put its data changes back: nothing is undone now. Undo again to start over.",
      errors: ["this receipt was taken over by another undo attempt", e.message],
    });
  }
  if (!samePending(now, ours, u.attempt)) {
    return answer(409, "busy", {
      ok: false, undone: false, pending: true, retryable: true, summary: u.couldNot, restored: [], conflicts: [],
      error: "Another undo attempt took this receipt over while this one waited for the canvas and is finishing it; the data changes are undone. Undo again to see how it ended.",
      errors: ["this receipt was taken over by another undo attempt", e.message],
    });
  }
  return pendingAnswer(u, ours, first, e);
}

/** A request that names a trash entry the undo under way did not restore: refused with the undo left pending as it is. */
function otherTrash(u: CanvasUndo, pending: UndoPending, trashId: string): Response {
  const conflicts: UndoConflict[] = [{
    entity: "change", id: `trash:${trashId}`.slice(0, 400), code: "unsupported",
    message: `this receipt's undo is already under way and did not restore trash entry ${trashId}; finish it without trashId, then restore the trash entry on its own`.slice(0, 500),
  }];
  const count = u.receipt.changes.length;
  if (u.preview) return previewOf(u.couldNot, count, new UndoAbortedError([], conflicts), { pending: true });
  return answer(409, "refused-pending", {
    ok: false, undone: false, pending: true, retryable: false, summary: u.couldNot, restored: [], conflicts, errors: [],
    unconfirmedNodeIds: [...pending.restored, ...pending.reparented], canvas: pendingSummary(pending, u.canvasId),
    error: "This receipt's undo is already under way without that trash entry, so nothing was changed. Undo again without trashId to finish it.",
  });
}

/**
 * The store half is undone, and its canvas restore is not confirmed: the canvas was not reached or did not confirm it,
 * no grant could be issued to reach it, or a stored canvas a put-back must check could not be read.
 */
function pendingAnswer(u: CanvasUndo, pending: UndoPending, first: Committed | null, e: CanvasUnavailableError): Response {
  const error = e.code === "canvas-grant-unavailable"
    ? "The data changes are undone, but no canvas grant could be issued to finish the canvas restore. Undo again to finish; the data changes are not undone twice."
    : e instanceof StoredCanvasUnavailableError
      ? `The data changes are undone, but the canvas restore could not be finished nor the data changes put back: ${e.message}. Undo again to finish; the data changes are not undone twice.`
      : "The data changes are undone and the canvas restore was sent, but the canvas did not confirm it. Undo again to finish; the data changes are not undone twice.";
  return answer(503, "pending", {
    ok: false, undone: false, pending: true, retryable: true, canvasConfirmed: false, summary: `Undo not finished: ${u.receipt.summary}`,
    restored: first?.data.restored ?? [], canvas: pendingSummary(pending, u.canvasId), unconfirmedNodeIds: [...pending.restored, ...pending.reparented],
    error, errors: [e.message], conflicts: [],
  });
}

export const GET = apiRoute(path, "GET", (req) => {
  const query = parseQuery(req, ListQuerySchema);
  if (!query.ok) return query.res;
  const store = new ReceiptStore(storeOf(req));
  if (query.data.previous) return previousRunReceipt(req, store);
  const limit = query.data.limit ?? 50;
  let list = query.data.runId ? store.listByRun(query.data.runId) : store.list(query.data.scope, limit);
  if (query.data.runId) {
    if (query.data.scope !== undefined) list = list.filter((r) => r.scope === query.data.scope);
    list = list.slice(0, limit);
  }
  return Response.json({ receipts: list }, { headers: noStore });
});

export const POST = apiRoute(path, "POST", async (req) => {
  if (Number(req.headers.get("content-length") ?? 0) > RECORD_BODY_MAX) {
    return Response.json({ ok: false, error: `the body is over ${RECORD_BODY_MAX} bytes` }, { status: 413, headers: noStore });
  }
  const raw = await readJson(req, RECORD_BODY_MAX);
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if ("record" in raw) {
      const record = RecordBodySchema.safeParse(raw);
      return record.success ? recordCanvasRemoval(req, record.data.record) : badInput(record.error.issues);
    }
    if ("confirm" in raw) {
      const confirm = ConfirmBodySchema.safeParse(raw);
      return confirm.success ? confirmCanvasRemoval(req, confirm.data.confirm) : badInput(confirm.error.issues);
    }
    if ("cancel" in raw) {
      const cancel = CancelBodySchema.safeParse(raw);
      return cancel.success ? cancelCanvasRemoval(req, cancel.data.cancel) : badInput(cancel.error.issues);
    }
  }
  // A run's own credential is admitted here only to record, confirm or cancel its removals; undo stays with the person.
  if (readAuthConfig().mode === "google" && requestContext(req).credentialKind === "run") throw new RequestScopeError(403);
  const parsed = UndoBodySchema.safeParse(raw);
  if (!parsed.success) return badInput(parsed.error.issues);
  return undo(req, parsed.data);
});

async function undo(req: Request, data: UndoBody): Promise<Response> {
  const store = storeOf(req), receipts = new ReceiptStore(store), preview = new URL(req.url).searchParams.get("preview") === "1";
  if (data.trashId && !data.receiptId && !data.runId) return restoreTrashOnly(store, receipts, data.trashId, preview);

  const receipt = data.receiptId
    ? receipts.get(data.receiptId)
    : data.runId
      ? receipts.listByRun(data.runId).find((r) => r.undoneAt === null) ?? null
      : null;
  if (!receipt) return notFound("unknown receipt");
  if (receipt.undoneAt !== null) {
    const summary = `Receipt ${receipt.id} was already undone`;
    if (preview) return previewOf(summary, receipt.changes.length, new UndoAbortedError([summary]), { alreadyUndone: true });
    return alreadyUndone(receipt.id);
  }
  return undoReceipt(req, store, receipts, receipt, data.trashId, preview);
}

export const OPTIONS = scopedOptions(path);
