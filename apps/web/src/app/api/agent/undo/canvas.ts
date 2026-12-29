// Canvas changes in agent receipts: node removals and node edits (edit_nodes, recorded right after the write, see
// packages/agent edit-record.ts). The live run that removes nodes records the removal before the canvas
// changes. A record that names the clocks of the run's own canvas write is kept for the receipt and settled at undo,
// which restores it only when the canvas holds that write; one without clocks reaches a receipt only once the run
// confirms it. Undo restores through @stash/doc's guarded restore, checked against the sync server's own gate. The
// canvas half of an undo is planned on a scratch copy first, so a refusal never writes to the document, and the real
// document receives one update.
import { getIdentityStore, getStore, hasCanvasDocument, releaseSyncGrant, type ReceiptStore, type Store } from "@stash/data";
import { createCanvasDoc, NODE_EDIT_INVERSE_KIND, nodeEditIds, nodeEditInverseProblem, nodeRemovalInverseProblem, parseNodeRemovalInverse, restoreRemovedNodes, revertNodeEdit, splitRunEdits, keepChangedSince, dropRunFields, SERVER, type EditSkip, type NodeEditInverse, type LayerSourceItem, type NodeRemovalInverse, type NodeRestoreConflictCode, type UpdateCheckOptions } from "@stash/doc";
import { CanvasAgentChangeSchema, CanvasRemovalClocksSchema, parseAgentChange, type CanvasAgentChange, type UndoConflict, type UndoConflictCode } from "@stash/schema";
import * as Y from "yjs";
import { z } from "zod";
import { CanvasPeerError, openCanvasPeerGrant, sessionCanvasPeerGrant, withCanvasPeer, type SyncExactMode } from "@/agent-server/canvas-peer";
import { AgentHttpError, agentRunOf } from "@/agent-server/errors";
import { agentStore, cancelRunChangeOutcome, confirmRunChange, liveRun, liveRunForContext, preparedRunChange, prepareRunChange, runChangeRefusal, type LiveRun } from "@/agent-server/state";
import { requestStoreScope } from "@/lib/api-kit";
import { readAuthConfig } from "@/lib/auth/config";
import { requestContext } from "@/lib/auth/context";
import { findItem } from "@/library/server/catalog";
import { holdsUpdate } from "./pending";

export const CANVAS_REMOVAL_ACTION = "remove_nodes";
export const CANVAS_EDIT_ACTION = "edit_nodes";
/** Large enough for a run's worth of node snapshots; the route reads at most this many bytes. */
export const RECORD_BODY_MAX = 1024 * 1024;

export const RecordBodySchema = z.strictObject({
  record: z.strictObject({
    action: z.enum([CANVAS_REMOVAL_ACTION, CANVAS_EDIT_ACTION]),
    canvasId: z.string().trim().min(1).max(128),
    inverse: z.unknown(),
    clocks: CanvasRemovalClocksSchema.optional(),
    label: z.string().trim().min(1).max(200).optional(),
  }),
});
export type RecordBody = z.infer<typeof RecordBodySchema>;

const changeId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
/** The run's own removal took out exactly these nodes: the prepared change goes on the run's receipt. */
export const ConfirmBodySchema = z.strictObject({
  confirm: z.strictObject({
    canvasId: z.string().trim().min(1).max(128),
    changeId,
    removed: z.array(z.string().min(1).max(100)).min(1).max(500),
  }),
});
export type ConfirmBody = z.infer<typeof ConfirmBodySchema>;
/** The run removed nothing after all: the prepared change is taken back (it would never reach a receipt anyway). */
export const CancelBodySchema = z.strictObject({
  cancel: z.strictObject({ canvasId: z.string().trim().min(1).max(128), changeId }),
});
export type CancelBody = z.infer<typeof CancelBodySchema>;

/**
 * Whether a stored change belongs to the canvas half of an undo. Anything that says it is a canvas change goes there,
 * valid or not, and parseCanvasChanges refuses a malformed one before any planning or write.
 */
export const isCanvasChange = (change: Record<string, unknown>): boolean => change.kind === "canvas";

export type ParsedCanvasChange = { change: CanvasAgentChange } & ({ inverse: NodeRemovalInverse; edit?: undefined } | { edit: NodeEditInverse; inverse?: undefined });
const unsupported = (id: string, message: string): UndoConflict => ({ entity: "change", id: id.slice(0, 400), code: "unsupported", message: message.slice(0, 500) });
const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i]);

/**
 * The canvas changes of a receipt, checked whole: each must be a typed (v2) canvas change whose inverse is a valid
 * node removal or edit, whose nodeIds are exactly the ids that change took out or touched, and all of them on one canvas. Anything
 * else is refused as unsupported, before the canvas is opened or the store is touched.
 */
export function parseCanvasChanges(raw: readonly Record<string, unknown>[]): { ok: true; canvasId: string; changes: ParsedCanvasChange[] } | { ok: false; conflicts: UndoConflict[] } {
  const conflicts: UndoConflict[] = [], changes: ParsedCanvasChange[] = [];
  raw.forEach((c, i) => {
    const id = typeof c.canvasId === "string" ? `${c.canvasId}#${i}` : `canvas-change#${i}`;
    const parsed = parseAgentChange(c);
    if (parsed.version !== 2 || parsed.change.kind !== "canvas") {
      conflicts.push(unsupported(id, `corrupt canvas change: ${parsed.version === "invalid" ? parsed.error : "not a typed canvas change"}`));
      return;
    }
    const strict = CanvasAgentChangeSchema.safeParse(c);
    if (!strict.success) { conflicts.push(unsupported(id, `corrupt canvas change: ${strict.error.issues[0]?.message ?? "rejected"}`)); return; }
    if (strict.data.action === CANVAS_EDIT_ACTION) {
      const bad = nodeEditInverseProblem(strict.data.inverse), edit = strict.data.inverse as unknown as NodeEditInverse;
      if (bad) { conflicts.push(unsupported(id, `corrupt canvas edit: ${bad}`)); return; }
      if (!sameIds(strict.data.nodeIds, nodeEditIds(edit))) { conflicts.push(unsupported(id, "corrupt canvas edit: nodeIds do not match the edited nodes")); return; }
      changes.push({ change: strict.data, edit });
      return;
    }
    const problem = nodeRemovalInverseProblem(strict.data.inverse);
    if (problem) { conflicts.push(unsupported(id, `corrupt canvas removal: ${problem}`)); return; }
    const inverse = parseNodeRemovalInverse(strict.data.inverse);
    if (!sameIds(strict.data.nodeIds, inverse.removed)) { conflicts.push(unsupported(id, "corrupt canvas removal: nodeIds do not match the removed nodes")); return; }
    changes.push({ change: strict.data, inverse });
  });
  if (conflicts.length) return { ok: false, conflicts: conflicts.slice(0, 200) };
  const canvasIds = [...new Set(changes.map((c) => c.change.canvasId))];
  if (canvasIds.length !== 1) return { ok: false, conflicts: [unsupported("receipt", "a receipt can restore nodes on one canvas only")] };
  return { ok: true, canvasId: canvasIds[0]!, changes };
}

/** @stash/doc's restore conflicts, mapped onto the shared undo conflict codes; the doc code leads the message. */
const DOC_CONFLICT_CODES: Record<NodeRestoreConflictCode, UndoConflictCode> = {
  "node-exists": "occupied", "frame-full": "occupied", "parent-replaced": "occupied", "member-replaced": "occupied",
  "parent-missing": "dependency_missing", "member-missing": "missing",
  "parent-locked": "changed", "parent-changed": "changed", "member-moved": "changed", "member-locked": "changed", "member-changed": "changed", "group-changed": "changed",
  // The node came back after this removal and was removed again (Devin, with lane 2's a1ec84c): it is gone, and
  // restoring it would undo that later removal.
  "member-joined": "changed", "node-removed-again": "missing",
  invalid: "unsupported", rejected: "unsupported",
};
export const canvasConflict = (code: string, id: string, detail: string): UndoConflict => ({
  entity: "canvas_node", id: id.slice(0, 400), code: DOC_CONFLICT_CODES[code as NodeRestoreConflictCode] ?? "unsupported", message: `${code}: ${detail}`.slice(0, 500),
});
const KEPT: Record<EditSkip["why"], [UndoConflictCode, string]> = {
  changed: ["changed", "changed since the agent wrote it, so it was kept"],
  missing: ["missing", "is no longer on the canvas"],
  locked: ["changed", "is locked, so it was left as it is"],
  invalid: ["unsupported", "cannot take its earlier value now"],
  dependents: ["dependents_added", "holds nodes added since, so it was kept"],
};
const keptConflict = (s: EditSkip): UndoConflict => ({
  entity: "canvas_node", id: s.id.slice(0, 400), code: KEPT[s.why][0], message: `${s.keys.length ? `${s.keys.join(", ")}: ` : ""}${KEPT[s.why][1]}`.slice(0, 500),
});

/** The receipt of the latest earlier reply, in the calling run's own conversation, that stored one. */
export function previousRunReceipt(req: Request, receipts: ReceiptStore): Response {
  const refuse = refusal("recorded");
  let runId: string | undefined;
  try { runId = agentRunOf(req); } catch (e) { if (e instanceof AgentHttpError) return refuse(e.status, e.message); throw e; }
  const run = runId ? liveRun(runId) : undefined, scope = requestStoreScope(req);
  if (!run || run.storeScope.workspaceId !== scope.workspaceId || run.storeScope.userId !== scope.userId) return refuse(404, "Agent run is not live");
  const events = agentStore(run.storeScope).listMessages(run.conversationId).filter((m) => m.id !== run.replyId).flatMap((m) => m.events ?? []);
  const last = events.reverse().find((e) => e.type === "receipt"), receipt = last?.type === "receipt" ? receipts.get(last.receiptId) : null;
  return Response.json({ receipts: receipt ? [receipt] : [] }, { headers: noStore });
}
const noStore = { "cache-control": "no-store" };
const refusal = (key: "recorded" | "confirmed" | "cancelled") => (status: number, error: string) =>
  Response.json({ ok: false, [key]: false, error }, { status, headers: noStore });
type Refuse = ReturnType<typeof refusal>;

/**
 * The live run that may write this canvas's removals: the request's own run, for its own workspace, user and canvas.
 * In Google mode the request must carry that run's own credential (the route admits it for these bodies only), and
 * the run must be live on this canvas.
 */
function canvasRun(req: Request, canvasId: string, refuse: Refuse): { runId: string; run: LiveRun } | Response {
  let runId: string | undefined;
  try { runId = agentRunOf(req); } catch (e) { if (e instanceof AgentHttpError) return refuse(e.status, e.message); throw e; }
  if (!runId) return refuse(403, "only an agent run can record a canvas change");
  const run = liveRun(runId);
  if (readAuthConfig().mode === "google") {
    const actor = requestContext(req);
    if (actor.credentialKind !== "run" || actor.runId !== runId || actor.canvasId !== canvasId) return refuse(403, "only this canvas's own agent run can record its removal");
    if (!run || liveRunForContext(actor) !== run) return refuse(403, "Agent run is not live");
  }
  if (!run) return refuse(404, "Agent run is not live");
  const scope = requestStoreScope(req);
  if (run.storeScope.workspaceId !== scope.workspaceId || run.storeScope.userId !== scope.userId) {
    return refuse(403, "Agent run does not belong to this workspace or actor");
  }
  if (run.scope !== `canvas:${canvasId}`) return refuse(403, "Agent run is not on this canvas");
  return { runId, run };
}

/** Why the run took no change: the same answers recordRunChange's refusals always had. */
function runRefusal(runId: string, refuse: Refuse, what: string): Response {
  const why = runChangeRefusal(runId);
  return why === "journal-unavailable" || why === null
    ? refuse(503, `the run cannot ${what} for undo right now`)
    : why === "full" ? refuse(409, "the run holds too many changes to record another") : refuse(404, "Agent run is not live");
}

/** The run's prepared change n, when it is a removal on this canvas; null when the run holds no such prepared change. */
function preparedRemoval(runId: string, n: number, canvasId: string, actions: readonly string[] = [CANVAS_REMOVAL_ACTION]): CanvasAgentChange | null | "other" {
  const change = preparedRunChange(runId, n);
  if (!change) return null;
  const parsed = CanvasAgentChangeSchema.safeParse(change);
  return parsed.success && actions.includes(parsed.data.action) && parsed.data.canvasId === canvasId ? parsed.data : "other";
}

/**
 * POST /api/agent/undo {record}: prepares one canvas removal on the caller's live run, before the canvas changes, and
 * answers its changeId. With `clocks` the change is kept for the receipt, live or recovered, and undo settles it
 * against the canvas. Without them it is journaled but on no receipt until {confirm} says the run's own removal took
 * out exactly those nodes. Refused: nothing was kept, and the caller removes nothing.
 */
export function recordCanvasRemoval(req: Request, body: RecordBody["record"]): Response {
  const refuse = refusal("recorded");
  const live = canvasRun(req, body.canvasId, refuse);
  if (live instanceof Response) return live;
  const { runId, run } = live;
  if (body.action === CANVAS_EDIT_ACTION) return recordCanvasEdit(runId, run, body, refuse);
  const problem = nodeRemovalInverseProblem(body.inverse);
  if (problem) return refuse(400, `invalid canvas removal: ${problem}`.slice(0, 500));
  const inverse = parseNodeRemovalInverse(body.inverse);
  if (inverse.removed.length === 0) return refuse(400, "the removal removed no nodes");
  const change = CanvasAgentChangeSchema.safeParse({
    v: 2, kind: "canvas", action: CANVAS_REMOVAL_ACTION, canvasId: body.canvasId, nodeIds: inverse.removed, inverse, ...(body.clocks ? { clocks: body.clocks } : {}),
  });
  if (!change.success) return refuse(400, `invalid canvas change: ${change.error.issues[0]?.message ?? "rejected"}`.slice(0, 500));
  const n = inverse.removed.length + inverse.cascaded.length;
  // With clocks the canvas itself says whether the removal happened, so the change goes on the receipt confirmed or
  // not and undo settles it there (planCanvasRestore). Without them only {confirm} puts it on the receipt.
  const prepared = prepareRunChange(runId, change.data satisfies CanvasAgentChange, body.label ?? `Removed ${n} canvas node${n === 1 ? "" : "s"}`, body.clocks ? { keepUnconfirmed: true } : undefined);
  if (prepared === null) return runRefusal(runId, refuse, "record changes");
  return Response.json({ ok: true, recorded: true, runId, canvasId: body.canvasId, changeId: prepared, pending: run.changes?.length ?? 0 }, { headers: noStore });
}

/**
 * One edit of nodes the run already wrote. It must name its write's clocks: the canvas then says at undo whether the
 * write arrived, so the change goes on the receipt, live or recovered, without a confirm.
 */
function recordCanvasEdit(runId: string, run: LiveRun, body: RecordBody["record"], refuse: Refuse): Response {
  const problem = nodeEditInverseProblem(body.inverse);
  if (problem) return refuse(400, `invalid canvas edit: ${problem}`.slice(0, 500));
  if (!body.clocks) return refuse(400, "a canvas edit must name its write's clocks");
  const ids = nodeEditIds(body.inverse as NodeEditInverse);
  const change = CanvasAgentChangeSchema.safeParse({ v: 2, kind: "canvas", action: CANVAS_EDIT_ACTION, canvasId: body.canvasId, nodeIds: ids, inverse: body.inverse, clocks: body.clocks });
  if (!change.success) return refuse(400, `invalid canvas change: ${change.error.issues[0]?.message ?? "rejected"}`.slice(0, 500));
  const prepared = prepareRunChange(runId, change.data satisfies CanvasAgentChange, body.label ?? `Edited ${ids.length} canvas node${ids.length === 1 ? "" : "s"}`, { keepUnconfirmed: true });
  if (prepared === null) return runRefusal(runId, refuse, "record changes");
  return Response.json({ ok: true, recorded: true, runId, canvasId: body.canvasId, changeId: prepared, pending: run.changes?.length ?? 0 }, { headers: noStore });
}

/** The run's change n once it is confirmed (held for its receipt), when it is a removal on this canvas. */
function confirmedRemoval(run: LiveRun, n: number, canvasId: string): CanvasAgentChange | null {
  const entry = run.changeMeta?.find((m) => m.n === n);
  if (!entry || !run.changes?.includes(entry.change)) return null;
  const parsed = CanvasAgentChangeSchema.safeParse(entry.change);
  return parsed.success && parsed.data.action === CANVAS_REMOVAL_ACTION && parsed.data.canvasId === canvasId ? parsed.data : null;
}

const sameSet = (a: readonly string[], b: readonly string[]) => {
  const want = new Set(a);
  return want.size === a.length && new Set(b).size === b.length && a.length === b.length && b.every((id) => want.has(id));
};

/**
 * POST /api/agent/undo {confirm}: the run's live removal took out exactly the prepared change's nodes (any order), so
 * the change goes on the run's receipt. Same run checks as {record}. A repeat (the answer was lost) answers 200 again.
 * 404: the run holds no such prepared change (unknown, cancelled, or the run ended). 409 mismatch: `removed` is not
 * exactly the change's nodeIds, or the change is not a removal on this canvas. 503: the commit mark could not be
 * written, or the run's journal failed, was set aside or was moved (lane 3's journal-unavailable). On any refusal the
 * change stays off the receipt, and the caller puts its removed nodes back.
 */
export function confirmCanvasRemoval(req: Request, body: ConfirmBody["confirm"]): Response {
  const refuse = refusal("confirmed");
  const live = canvasRun(req, body.canvasId, refuse);
  if (live instanceof Response) return live;
  const { runId } = live, ok = () => Response.json({ ok: true, confirmed: true, runId, canvasId: body.canvasId, changeId: body.changeId }, { headers: noStore });
  const prepared = preparedRemoval(runId, body.changeId, body.canvasId);
  if (prepared === null) {
    const confirmed = confirmedRemoval(live.run, body.changeId, body.canvasId);
    if (!confirmed) return refuse(404, "the run holds no such prepared change");
    return sameSet(confirmed.nodeIds, body.removed) ? ok() : refuse(409, "mismatch: removed is not exactly the nodes this change records");
  }
  if (prepared === "other") return refuse(409, "mismatch: the change is not a node removal on this canvas");
  if (!sameSet(prepared.nodeIds, body.removed)) return refuse(409, "mismatch: removed is not exactly the nodes this change records");
  if (!confirmRunChange(runId, body.changeId)) return runRefusal(runId, refuse, "confirm changes");
  return ok();
}

/**
 * POST /api/agent/undo {cancel}: takes back a prepared change the run did not carry out. Each answer says whether
 * the change is off the run, whether that will hold across a restart, and whether asking again can help:
 * - 200 cancelled: true. It is off the run for good, here and for recovery.
 * - 200 cancelled: "uncertain", durable: false, retryable: false. It is off the run, and a restart reads the take-back
 *   from what the OS holds and leaves it out too; but the take-back could not be flushed to disk, so a power loss
 *   before the OS writes it could still bring it back on a recovered receipt (for a change with clocks, undo then
 *   restores it only if the canvas holds the run's own write, so nothing the run did not remove comes back). The
 *   journal takes no more writes, so asking again cannot change that: a repeat answers 404.
 * - 503 cancelled: false, retryable: true. Nothing reached the journal: the change stays exactly as it was, here and
 *   for recovery. A change with clocks stays on the receipt (`kept`), where undo restores it only if the canvas holds
 *   the run's own write; one without stays unconfirmed and never reaches the receipt. Asking again may work.
 * - 404 when the run holds no such prepared change; 409 when it is confirmed already (it stays on the run's receipt)
 *   or is not a removal on this canvas.
 */
export function cancelCanvasRemoval(req: Request, body: CancelBody["cancel"]): Response {
  const refuse = refusal("cancelled");
  const live = canvasRun(req, body.canvasId, refuse);
  if (live instanceof Response) return live;
  const { runId } = live, which = { runId, canvasId: body.canvasId, changeId: body.changeId };
  // the run also takes back an edit it has reverted itself, so its receipt never re-applies over a later write
  const prepared = preparedRemoval(runId, body.changeId, body.canvasId, [CANVAS_REMOVAL_ACTION, CANVAS_EDIT_ACTION]);
  if (prepared === null) {
    return confirmedRemoval(live.run, body.changeId, body.canvasId)
      ? refuse(409, "the change is confirmed and stays on the run's receipt")
      : refuse(404, "the run holds no such prepared change");
  }
  if (prepared === "other") return refuse(409, "mismatch: the change is not a node removal on this canvas");
  const outcome = cancelRunChangeOutcome(runId, body.changeId);
  if (outcome === "none") return refuse(404, "the run holds no such prepared change");
  if (outcome === "kept") {
    const kept = prepared.clocks !== undefined;
    return Response.json({
      ok: false, cancelled: false, kept, durable: true, retryable: true, ...which,
      error: kept
        ? "the change could not be taken back: it stays on the run's receipt, and undo restores it only if the canvas holds the run's own write"
        : "the change could not be taken back: it stays unconfirmed and never reaches the run's receipt",
    }, { status: 503, headers: noStore });
  }
  if (outcome === "uncertain") {
    return Response.json({
      ok: true, cancelled: "uncertain", durable: false, retryable: false, ...which,
      warning: prepared.clocks !== undefined
        ? "the change is taken back here and after a restart, but the take-back could not be flushed to disk: a power loss now could still bring it back on a recovered receipt, where undo restores it only if the canvas holds the run's own write. Cancelling again cannot change that."
        : "the change is taken back here and after a restart, but the take-back could not be flushed to disk; it was never confirmed, so it reaches no receipt either way. Cancelling again cannot change that.",
    }, { headers: noStore });
  }
  return Response.json({ ok: true, cancelled: true, durable: true, ...which }, { headers: noStore });
}

export type CanvasPlan =
  | { ok: true; update: Uint8Array | null; restored: string[]; reparented: string[]; alreadyRestored: number; notApplied: string[]; skipped: UndoConflict[] }
  | { ok: false; conflicts: UndoConflict[] };

/** Whether the canvas received the run's own removal: always for a change without clocks (confirmed when recorded). */
export const removalApplied = (doc: Y.Doc, change: CanvasAgentChange): boolean => !change.clocks || holdsUpdate(doc, change.clocks);

/**
 * An edit is reverted value by value: what someone wrote since is kept and named in `skipped` (a partial undo). When
 * nothing at all can be put back and something was kept, the plan is refused with those as its conflicts.
 * Replays each change's inverse, newest first, on a scratch copy of `doc`. Later removals can depend on earlier
 * ones (a member removed before its section), so they are replayed in order rather than checked one by one against
 * the live document. Returns the single update that takes `doc` to the restored state, or every conflict.
 * A removal that carries clocks the canvas does not hold never happened (the run stopped before its write, or found
 * the nodes changed and wrote nothing): it is left out, its nodes are listed in notApplied, and whatever people did to
 * them stays as it is.
 */
export function planCanvasRestore(doc: Y.Doc, changes: readonly ParsedCanvasChange[], gate: UpdateCheckOptions): CanvasPlan {
  const scratch = createCanvasDoc();
  try {
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
    const conflicts: UndoConflict[] = [], restored: string[] = [], reparented: string[] = [], notApplied: string[] = [];
    const skipped: EditSkip[] = [], touched = new Set<string>();
    /** Names each node's kept fields once, for the first reason found. */
    const skip = (found: readonly EditSkip[]) => {
      for (const s of found) {
        const told = skipped.filter((o) => o.id === s.id), keys = s.keys.filter((k) => !told.some((o) => o.keys.includes(k)));
        if (!told.length || keys.length) skipped.push({ ...s, keys });
      }
    };
    let alreadyRestored = 0;
    const applied = changes.filter((c) => removalApplied(doc, c.change) || (notApplied.push(...c.change.nodeIds), false));
    // The edits between two removals are undone as the one change they amount to.
    const run = splitRunEdits(applied.map((c) => (c.edit ? { edit: c.edit } : { removal: c.inverse })));
    // A font deleted since cannot be put back, and the sync server would refuse the whole update for it.
    for (const n of run.whole.edited) {
      const font = n.fields.find((f) => f.key === "fontItemId");
      if (!font || typeof font.before !== "string" || !gate.resolveItem || gate.resolveItem(font.before, { binding: "font" })) continue;
      const keys = ["fontItemId", "fontFamily"];
      dropRunFields(run, n.id, keys);
      skip([{ id: n.id, keys, why: "invalid" }]);
    }
    if (applied.some((c) => !c.edit) && (run.whole.edited.length || run.whole.added.length)) {
      const judge = createCanvasDoc();
      try {
        Y.applyUpdate(judge, Y.encodeStateAsUpdate(doc));
        skip(keepChangedSince(judge, run, SERVER));
      } finally { judge.destroy(); }
    }
    for (let i = applied.length - 1; i >= 0; i--) {
      const { inverse, edit } = applied[i]!, part = run.parts[i];
      if (part) {
        const done = revertNodeEdit(scratch, part, SERVER);
        for (const id of [...done.reverted, ...done.removed]) touched.add(id);
        skip(done.skipped);
      }
      if (edit) continue;
      const out = restoreRemovedNodes(scratch, inverse, SERVER, { gate });
      if (out.status === "refused") { conflicts.push(...out.conflicts.map((c) => canvasConflict(c.code, c.id, c.detail))); break; }
      if (out.status === "already-restored") alreadyRestored++;
      else { restored.push(...out.restored); reparented.push(...out.reparented); }
    }
    restored.push(...touched);
    skip((run.whole.kept ?? []).filter((id) => scratch.getMap("artboards").has(id) || scratch.getMap("sections").has(id)).map((id) => ({ id, keys: [], why: "changed" })));
    const kept = skipped.map(keptConflict);
    if (conflicts.length) return { ok: false, conflicts: conflicts.slice(0, 200) };
    if (kept.length && !restored.length && !reparented.length && !alreadyRestored) return { ok: false, conflicts: kept.slice(0, 200) };
    return { ok: true, update: restored.length || reparented.length ? Y.encodeStateAsUpdate(scratch, Y.encodeStateVector(doc)) : null, restored: [...new Set(restored)], reparented, alreadyRestored, notApplied, skipped: kept.slice(0, 200) };
  } finally { scratch.destroy(); }
}

/**
 * The sync server's update gate (apps/sync beforeSync) as the restore must pass it, so a restore planned here is one
 * the server accepts: items resolved from the receipt's own store (inside the caller's transaction), an item node's
 * cached cover named under the media path the server expects for this workspace (`/w/<workspaceId>/media/...` in
 * Google mode, `/media/...` in open mode, so a cover of another workspace is refused in both), and subdocuments
 * registered for this canvas. A generated placeholder whose item is not materialized is refused rather than allowed
 * (the server admits one only for a live job of the connection that writes it).
 */
export function canvasRestoreGate(store: Store, canvasId: string): UpdateCheckOptions {
  const workspaceId = store.scope.workspaceId;
  return {
    resolveItem: (id) => findItem(id, store) as LayerSourceItem | null,
    mediaPathPrefix: readAuthConfig().mode === "google" ? `/w/${workspaceId}` : "",
    subdocExists: (guid) => hasCanvasDocument(getIdentityStore(), { workspaceId, canvasId, subdocGuid: guid }),
  };
}

export class CanvasUnavailableError extends Error {
  /** `canvasId`: the canvas that could not be read, when it is not the receipt's own. */
  constructor(readonly code: "canvas-grant-unavailable" | "canvas-unreachable", message: string, readonly canvasId?: string) { super(message); this.name = "CanvasUnavailableError"; }
}

export type CanvasGrant = { documentName: string; token: string };

/**
 * The authority an undo opens the receipt's canvas with. Open mode uses the open grant. Google mode uses the signed-in
 * person's own live session, exactly as /api/canvases/[canvasId]/sync-grant does for their tab: the canvas must be
 * a live canvas of the request's workspace, and mintSyncGrant checks the session and the membership. A run's
 * credential never undoes. The function it returns throws CanvasUnavailableError("canvas-grant-unavailable") when no
 * grant can be minted; this one never throws for that.
 */
export function receiptCanvasGrant(req: Request, canvasId: string): () => CanvasGrant {
  if (readAuthConfig().mode === "open") return () => grantOrRefuse(() => openCanvasPeerGrant(canvasId));
  const actor = requestContext(req);
  // Refused when a grant is asked for, not here, as every other failure to get one is: a resume reads its pending record
  // first, and answers that its data changes are undone and its canvas restore is not finished.
  if (actor.credentialKind !== "session") return () => { throw new CanvasUnavailableError("canvas-grant-unavailable", "only a signed-in person can undo canvas changes"); };
  const scope = requestStoreScope(req);
  return () => {
    getStore(scope).assertCanvasReference(canvasId);
    return grantOrRefuse(() => sessionCanvasPeerGrant({ workspaceId: scope.workspaceId, userId: scope.userId, sessionId: actor.sessionId }, canvasId));
  };
}
function grantOrRefuse(mint: () => CanvasGrant): CanvasGrant {
  try { return mint(); } catch (e) {
    if (e instanceof CanvasPeerError) throw new CanvasUnavailableError("canvas-grant-unavailable", "no canvas grant could be issued for this undo");
    throw e;
  }
}

/**
 * Opens the canvas with a fresh grant, runs `fn` on the synced document, and waits for the server to confirm. A restore
 * opens it with `exact: "restores"`, so the sync server checks the restore against the state it was planned on and
 * refuses it, storing nothing, when the canvas changed since; that rejects here as an unconfirmed write. A server that
 * does not confirm it checks exact restores is sent nothing (canvas-peer.ts). The grant serves this one connection and
 * is released once it is over, whatever the outcome, so a retried undo leaves no grants behind.
 */
export async function withGrantedCanvas<T>(grant: () => CanvasGrant, fn: (doc: Y.Doc) => T, opts: { exact?: SyncExactMode } = {}): Promise<T> {
  const g = grant();
  try { return await withCanvasPeer(g.documentName, fn, { token: g.token, ...opts }); }
  catch (e) {
    if (e instanceof CanvasPeerError) throw new CanvasUnavailableError("canvas-unreachable", `the canvas did not confirm the restore (${e.message})`);
    throw e;
  } finally {
    // A release that fails leaves the grant to expire with its five minutes; it never fails the undo.
    try { releaseSyncGrant(getIdentityStore(), g.token); } catch { /* expires on its own */ }
  }
}
