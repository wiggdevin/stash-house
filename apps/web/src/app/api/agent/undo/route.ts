import { isStoreAccessError, isUndoConflictError, ReceiptStore, revertAgentChange, type Store } from "@stash/data";
import { SERVER } from "@stash/doc";
import { parseAgentChange, type AgentReceipt, type RowDiff, type StoreAgentChange, type UndoConflict } from "@stash/schema";
import * as Y from "yjs";
import { z } from "zod";
import { apiRoute, badInput, notFound, parseQuery, scopedOptions, storeOf } from "@/lib/api-kit";
import { readAuthConfig } from "@/lib/auth/config";
import { requestContext, RequestScopeError } from "@/lib/auth/context";
import { readJson } from "@/library/server/http";
import {
  CanvasUnavailableError, canvasItemResolver, isCanvasChange, parseCanvasChanges, planCanvasRestore, RECORD_BODY_MAX, RecordBodySchema,
  receiptCanvasGrant, recordCanvasRemoval, withGrantedCanvas, type CanvasGrant, type CanvasPlan,
} from "./canvas";
import { restoreTrashEntry, undoLegacyChange } from "./legacy";

export const dynamic = "force-dynamic";
const path = "/api/agent/undo";
const noStore = { "cache-control": "no-store" };

const ListQuerySchema = z.object({
  scope: z.string().trim().min(1).max(120).optional(),
  runId: z.string().trim().min(1).max(120).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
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
const alreadyUndone = (receiptId: string, extra: Record<string, unknown> = {}) =>
  Response.json({ ok: false, undone: false, alreadyUndone: true, summary: `Receipt ${receiptId} was already undone`, restored: [], ...extra }, { headers: noStore });
/** Thrown at the end of a dry run so the store transaction rolls back after every inverse has run. */
class DryRun extends Error {
  constructor(readonly restored: unknown[], readonly plan: (CanvasPlan & { ok: true }) | null = null) { super("dry run"); this.name = "DryRun"; }
}

/** Receipts whose canvas undo is between its store commit and the canvas's confirmation, in this process. */
const UNDOING = Symbol.for("stash.agent-undo.in-flight");
const undoing = (): Set<string> => ((globalThis as typeof globalThis & { [UNDOING]?: Set<string> })[UNDOING] ??= new Set());

const labelOf = (change: Record<string, unknown>) =>
  typeof change.action === "string" ? change.action : typeof change.trashId === "string" ? `trash:${change.trashId}` : "unknown";

/** What the store half of an undo did: the restored rows, and the typed changes it reverted (for put-back). */
interface DataOutcome { restored: unknown[]; reverted: StoreAgentChange[]; exact: boolean }

/**
 * Applies the store (non-canvas) inverses of a receipt, newest first. Call inside a store transaction: typed (v2)
 * changes revert exactly through @stash/data and refuse with typed conflicts, legacy (v1) changes keep their old
 * path, and any refusal or failure throws so the caller's transaction rolls the whole receipt back.
 * With `tolerateUndone`, a typed change whose rows are already back exactly (lane 3's crash window: the store half
 * committed, the receipt was never marked) counts as done instead of refusing the receipt.
 */
function undoDataChanges(store: Store, receipts: ReceiptStore, changes: readonly Record<string, unknown>[], trashId?: string, opts: { tolerateUndone?: boolean } = {}): DataOutcome {
  const out: unknown[] = [], reverted: StoreAgentChange[] = [], errors: string[] = [], conflicts: UndoConflict[] = [];
  let exact = true;
  if (trashId) {
    exact = false;
    try {
      const r = restoreTrashEntry(store, receipts, trashId);
      if (r) out.push(r);
      else errors.push(`trash entry ${trashId} not found`);
    } catch (e) {
      if (isStoreAccessError(e)) throw e;
      errors.push(e instanceof Error ? e.message : `failed to restore trash ${trashId}`);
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
        out.push({ action: parsed.change.action, restored: revertAgentChange(store, parsed.change) });
        reverted.push(parsed.change);
      } catch (e) {
        if (isUndoConflictError(e)) {
          if (opts.tolerateUndone && e.conflicts.length === 1 && e.conflicts[0]!.code === "already_undone") out.push({ action: parsed.change.action, alreadyUndone: true });
          else conflicts.push(...e.conflicts);
        } else if (isStoreAccessError(e)) throw e;
        else errors.push(e instanceof Error ? e.message : `failed to undo ${parsed.change.action}`);
      }
      continue;
    }
    exact = false;
    try {
      const r = undoLegacyChange(store, receipts, change);
      if (r !== null && r !== undefined) out.push(r);
      else errors.push(`could not undo ${labelOf(change)}`);
    } catch (e) {
      if (isUndoConflictError(e)) conflicts.push(...e.conflicts);
      else if (isStoreAccessError(e)) throw e;
      else errors.push(e instanceof Error ? e.message : `failed to undo ${labelOf(change)}`);
    }
  }
  if (errors.length > 0 || conflicts.length > 0) throw new UndoAbortedError(errors, conflicts.slice(0, 200));
  return { restored: out, reverted, exact };
}

/** The change that puts back what reverting `change` restored: each row's before and after swapped. */
function forwardOf(change: StoreAgentChange): StoreAgentChange {
  const rows = Object.fromEntries(Object.entries(change.rows).map(([k, ds]) => [k, (ds as RowDiff<unknown>[]).map((d) => ({ before: d.after, after: d.before }))]));
  return { ...change, rows: rows as StoreAgentChange["rows"] };
}

/**
 * Puts the store half of an unconfirmed canvas undo back, in one transaction, so the receipt stays whole and
 * undoable. Only an all-typed store half can be put back exactly, and only while its rows still hold what the undo
 * wrote (or already hold what the run left): a person's other edit since then wins, and the store half then stays
 * undone. Returns whether it was put back.
 */
function putDataBack(store: Store, data: DataOutcome): boolean {
  if (!data.exact) return false;
  try {
    store.transaction(() => {
      for (const change of [...data.reverted].reverse()) {
        try { revertAgentChange(store, forwardOf(change)); } catch (e) {
          if (!(isUndoConflictError(e) && e.conflicts.every((c) => c.code === "already_undone"))) throw e;
        }
      }
    });
    return true;
  } catch (e) {
    if (isUndoConflictError(e)) return false;
    throw e;
  }
}

function refusal(e: UndoAbortedError, summary: string, extra: Record<string, unknown> = {}): Response {
  return Response.json(
    { ok: false, undone: false, error: e.message, errors: e.errors, conflicts: e.conflicts, summary, restored: [], ...extra },
    { status: e.conflicts.length > 0 ? 409 : 422, headers: noStore },
  );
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
      return Response.json({ ok: false, undone: false, alreadyRestored: true, summary: `Trash entry ${result.trashId} was already restored`, restored: result });
    }
    return Response.json({ ok: true, undone: true, summary: `Restored ${result.entityType} ${result.entityId}`, restored: result.restored ?? result });
  } catch (e) {
    if (e instanceof DryRun) return previewOf(`Restore trash entry ${trashId}`, 1, null);
    if (isStoreAccessError(e)) throw e;
    const message = e instanceof Error ? e.message : `failed to restore trash ${trashId}`;
    if (preview) return previewOf(`Restore trash entry ${trashId}`, 1, new UndoAbortedError([message]));
    return Response.json({ ok: false, undone: false, error: message, errors: [message], conflicts: [], restored: null }, { status: 422, headers: noStore });
  }
}

async function undoReceipt(req: Request, store: Store, receipts: ReceiptStore, receipt: AgentReceipt, trashId: string | undefined, preview: boolean): Promise<Response> {
  const couldNot = `Could not undo: ${receipt.summary}`;
  if (receipt.changes.some(isCanvasChange)) return undoCanvasReceipt(req, store, receipts, receipt, trashId, preview);
  try {
    const restored = store.transaction(() => {
      // Re-read inside the transaction, so a receipt is never undone twice.
      if (receipts.get(receipt.id)?.undoneAt != null) throw new AlreadyUndone();
      const out = undoDataChanges(store, receipts, receipt.changes, trashId).restored;
      if (preview) throw new DryRun(out);
      receipts.markUndone(receipt.id);
      return out;
    });
    return Response.json({ ok: true, undone: true, summary: `Undid: ${receipt.summary}`, restored }, { headers: noStore });
  } catch (e) {
    if (e instanceof DryRun) return previewOf(`Undo: ${receipt.summary}`, receipt.changes.length, null);
    if (e instanceof AlreadyUndone) return alreadyUndone(receipt.id);
    if (!(e instanceof UndoAbortedError)) throw e;
    return preview ? previewOf(couldNot, receipt.changes.length, e) : refusal(e, couldNot);
  }
}

/** A canvas undo whose store half committed: what it reverted and the canvas update it sent. */
interface Committed { data: DataOutcome; plan: CanvasPlan & { ok: true } }
const canvasSummary = (canvasId: string, plan: CanvasPlan & { ok: true }) =>
  ({ canvasId, restored: plan.restored, reparented: plan.reparented, alreadyRestored: plan.alreadyRestored });

/**
 * A receipt with canvas changes. Everything that can refuse runs in one synchronous turn on the synced canvas, inside
 * one store transaction: the store half is reverted first (so items the run deleted are back for the nodes that show
 * them), then the canvas half is planned on a scratch copy against that store. A conflict on either side rolls the
 * transaction back with nothing written anywhere. Otherwise the transaction commits and the one canvas update is
 * applied in the same turn, so no store edit can land between the two. The receipt is marked undone once the sync
 * server confirms the update. A lost confirmation is retried once on a fresh connection (Yjs drops what the server
 * already holds); if the canvas still cannot confirm, the store half is put back so the receipt stays undoable.
 */
async function undoCanvasReceipt(req: Request, store: Store, receipts: ReceiptStore, receipt: AgentReceipt, trashId: string | undefined, preview: boolean): Promise<Response> {
  const couldNot = `Could not undo: ${receipt.summary}`, count = receipt.changes.length;
  const refuse = (e: UndoAbortedError, extra: Record<string, unknown> = {}) => (preview ? previewOf(couldNot, count, e, extra) : refusal(e, couldNot, extra));
  const parsed = parseCanvasChanges(receipt.changes.filter(isCanvasChange));
  if (!parsed.ok) return refuse(new UndoAbortedError([], parsed.conflicts));
  const { canvasId, changes } = parsed, dataChanges = receipt.changes.filter((c) => !isCanvasChange(c));
  const unavailable = (e: CanvasUnavailableError, extra: Record<string, unknown> = {}) => {
    const err = new UndoAbortedError([e.message], [{ entity: "change", id: canvasId, code: "unsupported", message: `${e.code}: ${e.message}`.slice(0, 500) }]);
    if (preview) return previewOf(couldNot, count, err);
    return Response.json(
      { ok: false, undone: false, error: e.message, errors: err.errors, conflicts: err.conflicts, summary: couldNot, restored: [], canvasRestoreSent: false, ...extra },
      { status: e.code === "canvas-unreachable" ? 503 : 409, headers: noStore },
    );
  };
  let grant: () => CanvasGrant;
  try { grant = receiptCanvasGrant(req, canvasId); } catch (e) { if (e instanceof CanvasUnavailableError) return unavailable(e); throw e; }

  const inFlight = undoing();
  if (!preview && inFlight.has(receipt.id)) {
    return Response.json({ ok: false, undone: false, error: "this receipt is being undone already", summary: couldNot, restored: [] }, { status: 409, headers: noStore });
  }
  if (!preview) inFlight.add(receipt.id);
  // Assigned inside the canvas callback, so kept on an object the type checker does not narrow.
  const at: { done: Committed | null; sent: boolean } = { done: null, sent: false };
  try {
    try {
      await withGrantedCanvas(grant, (doc) => {
        const done = at.done = store.transaction((): Committed => {
          if (receipts.get(receipt.id)?.undoneAt != null) throw new AlreadyUndone();
          const data = undoDataChanges(store, receipts, dataChanges, trashId, { tolerateUndone: true });
          const plan = planCanvasRestore(doc, changes, canvasItemResolver(store));
          if (!plan.ok) throw new UndoAbortedError([], plan.conflicts);
          if (preview) throw new DryRun(data.restored, plan);
          if (!plan.update) receipts.markUndone(receipt.id);
          return { data, plan };
        });
        const update = done.plan.update;
        if (update) { Y.applyUpdate(doc, update, SERVER); at.sent = true; }
      });
    } catch (e) {
      if (e instanceof DryRun) return previewOf(`Undo: ${receipt.summary}`, count, null, { canvas: canvasSummary(canvasId, e.plan!) });
      if (e instanceof AlreadyUndone) return alreadyUndone(receipt.id);
      if (e instanceof UndoAbortedError) return refuse(e);
      if (!at.done) { if (e instanceof CanvasUnavailableError) return unavailable(e); throw e; }
      return await unconfirmed(store, receipts, receipt, grant, canvasId, at.done, at.sent, couldNot);
    }
    const finished = at.done;
    if (!finished) throw new Error("canvas undo did not run");
    if (finished.plan.update) receipts.markUndone(receipt.id);
    return Response.json({ ok: true, undone: true, summary: `Undid: ${receipt.summary}`, restored: finished.data.restored, canvas: canvasSummary(canvasId, finished.plan) }, { headers: noStore });
  } finally {
    if (!preview) inFlight.delete(receipt.id);
  }
}

/**
 * The store half committed but the canvas did not confirm its update. Deliver the same update once more; when that
 * cannot be confirmed either, put the store half back (receipt unmarked, retry finishes it), or, when it cannot be
 * put back exactly, keep it, mark the receipt undone and say which nodes the canvas may still lack.
 */
async function unconfirmed(
  store: Store, receipts: ReceiptStore, receipt: AgentReceipt, grant: () => CanvasGrant, canvasId: string,
  done: Committed, sent: boolean, couldNot: string,
): Promise<Response> {
  const canvas = canvasSummary(canvasId, done.plan), update = done.plan.update;
  let reason = "the canvas did not confirm the restore";
  if (update) {
    try {
      await withGrantedCanvas(grant, (doc) => { Y.applyUpdate(doc, update, SERVER); });
      receipts.markUndone(receipt.id);
      return Response.json({ ok: true, undone: true, summary: `Undid: ${receipt.summary}`, restored: done.data.restored, canvas: { ...canvas, redelivered: true } }, { headers: noStore });
    } catch (e) {
      if (!(e instanceof CanvasUnavailableError)) throw e;
      reason = e.message;
    }
  }
  const conflicts: UndoConflict[] = [{ entity: "change", id: canvasId, code: "unsupported", message: `canvas-unconfirmed: ${reason}`.slice(0, 500) }];
  if (putDataBack(store, done.data)) {
    return Response.json({
      ok: false, undone: false, retryable: true, canvasRestoreSent: sent, canvasConfirmed: false, canvas, summary: couldNot, restored: [],
      error: "The canvas did not confirm the restore, so the data changes were put back. The canvas may already show the nodes; undo again to finish.",
      errors: [reason], conflicts,
    }, { status: 503, headers: noStore });
  }
  receipts.markUndone(receipt.id);
  return Response.json({
    ok: false, undone: true, partial: true, canvasRestoreSent: sent, canvasConfirmed: false, canvas, unconfirmedNodeIds: [...done.plan.restored, ...done.plan.reparented],
    summary: `Undid the data changes of: ${receipt.summary}`, restored: done.data.restored,
    error: "The data changes were undone, but the canvas did not confirm the restore of its nodes and the data changes could not be put back exactly.",
    errors: [reason], conflicts,
  }, { status: 503, headers: noStore });
}

export const GET = apiRoute(path, "GET", (req) => {
  const query = parseQuery(req, ListQuerySchema);
  if (!query.ok) return query.res;
  const store = new ReceiptStore(storeOf(req));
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
  if (raw && typeof raw === "object" && !Array.isArray(raw) && "record" in raw) {
    const record = RecordBodySchema.safeParse(raw);
    return record.success ? recordCanvasRemoval(req, record.data.record) : badInput(record.error.issues);
  }
  // A run's own credential is admitted here only to record its removals; undo stays with the person.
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
