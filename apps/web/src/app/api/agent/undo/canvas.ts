// Canvas node removals in agent receipts: record them on the live run that removed the nodes, and restore them on
// undo through @stash/doc's guarded restore. The canvas half of an undo is planned on a scratch copy first, so a
// refusal never writes to the document, and the real document receives one update.
import { getStore, type Store } from "@stash/data";
import { createCanvasDoc, nodeRemovalInverseProblem, parseNodeRemovalInverse, restoreRemovedNodes, SERVER, type LayerSourceItem, type NodeRemovalInverse, type NodeRestoreConflictCode } from "@stash/doc";
import { CanvasAgentChangeSchema, parseAgentChange, type CanvasAgentChange, type UndoConflict, type UndoConflictCode } from "@stash/schema";
import * as Y from "yjs";
import { z } from "zod";
import { CanvasPeerError, openCanvasPeerGrant, sessionCanvasPeerGrant, withCanvasPeer } from "@/agent-server/canvas-peer";
import { AgentHttpError, agentRunOf } from "@/agent-server/errors";
import { liveRun, liveRunForContext, recordRunChange, runChangeRefusal } from "@/agent-server/state";
import { requestStoreScope } from "@/lib/api-kit";
import { readAuthConfig } from "@/lib/auth/config";
import { requestContext } from "@/lib/auth/context";
import { findItem } from "@/library/server/catalog";

export const CANVAS_REMOVAL_ACTION = "remove_nodes";
/** Large enough for a run's worth of node snapshots; the route reads at most this many bytes. */
export const RECORD_BODY_MAX = 1024 * 1024;

export const RecordBodySchema = z.strictObject({
  record: z.strictObject({
    action: z.literal(CANVAS_REMOVAL_ACTION),
    canvasId: z.string().trim().min(1).max(128),
    inverse: z.unknown(),
    label: z.string().trim().min(1).max(200).optional(),
  }),
});
export type RecordBody = z.infer<typeof RecordBodySchema>;

/**
 * Whether a stored change belongs to the canvas half of an undo. Anything that says it is a canvas change goes there,
 * valid or not, and parseCanvasChanges refuses a malformed one before any planning or write.
 */
export const isCanvasChange = (change: Record<string, unknown>): boolean => change.kind === "canvas";

export interface ParsedCanvasChange { change: CanvasAgentChange; inverse: NodeRemovalInverse }
const unsupported = (id: string, message: string): UndoConflict => ({ entity: "change", id: id.slice(0, 400), code: "unsupported", message: message.slice(0, 500) });
const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i]);

/**
 * The canvas changes of a receipt, checked whole: each must be a typed (v2) canvas change whose inverse is a valid
 * node removal, whose nodeIds are exactly the ids that removal took out, and all of them on one canvas. Anything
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
    if (strict.data.action !== CANVAS_REMOVAL_ACTION) { conflicts.push(unsupported(id, `canvas change ${strict.data.action} cannot be undone here`)); return; }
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
  "member-joined": "changed",
  invalid: "unsupported", rejected: "unsupported",
};
export const canvasConflict = (code: string, id: string, detail: string): UndoConflict => ({
  entity: "canvas_node", id: id.slice(0, 400), code: DOC_CONFLICT_CODES[code as NodeRestoreConflictCode] ?? "unsupported", message: `${code}: ${detail}`.slice(0, 500),
});
const noStore = { "cache-control": "no-store" };
const refuse = (status: number, error: string) => Response.json({ ok: false, recorded: false, error }, { status, headers: noStore });

/**
 * POST /api/agent/undo {record}: adds one canvas removal to the caller's live run, so it lands in that run's receipt.
 * Only the run itself may record, for its own workspace, user and canvas. In Google mode the request must carry that
 * run's own credential (the route admits it for this body only), and the run must be live on this canvas.
 */
export function recordCanvasRemoval(req: Request, body: RecordBody["record"]): Response {
  let runId: string | undefined;
  try { runId = agentRunOf(req); } catch (e) { if (e instanceof AgentHttpError) return refuse(e.status, e.message); throw e; }
  if (!runId) return refuse(403, "only an agent run can record a canvas change");
  const run = liveRun(runId);
  if (readAuthConfig().mode === "google") {
    const actor = requestContext(req);
    if (actor.credentialKind !== "run" || actor.runId !== runId || actor.canvasId !== body.canvasId) return refuse(403, "only this canvas's own agent run can record its removal");
    if (!run || liveRunForContext(actor) !== run) return refuse(403, "Agent run is not live");
  }
  if (!run) return refuse(404, "Agent run is not live");
  const scope = requestStoreScope(req);
  if (run.storeScope.workspaceId !== scope.workspaceId || run.storeScope.userId !== scope.userId) {
    return refuse(403, "Agent run does not belong to this workspace or actor");
  }
  if (run.scope !== `canvas:${body.canvasId}`) return refuse(403, "Agent run is not on this canvas");
  const problem = nodeRemovalInverseProblem(body.inverse);
  if (problem) return refuse(400, `invalid canvas removal: ${problem}`.slice(0, 500));
  const inverse = parseNodeRemovalInverse(body.inverse);
  if (inverse.removed.length === 0) return refuse(400, "the removal removed no nodes");
  const change = CanvasAgentChangeSchema.safeParse({ v: 2, kind: "canvas", action: CANVAS_REMOVAL_ACTION, canvasId: body.canvasId, nodeIds: inverse.removed, inverse });
  if (!change.success) return refuse(400, `invalid canvas change: ${change.error.issues[0]?.message ?? "rejected"}`.slice(0, 500));
  const n = inverse.removed.length + inverse.cascaded.length;
  if (!recordRunChange(runId, change.data satisfies CanvasAgentChange, body.label ?? `Removed ${n} canvas node${n === 1 ? "" : "s"}`)) {
    // Nothing was kept: the caller puts the nodes back, so the canvas never holds a removal its receipt cannot undo.
    const why = runChangeRefusal(runId);
    return why === "journal-unavailable" || why === null
      ? refuse(503, "the run cannot record changes for undo right now")
      : why === "full" ? refuse(409, "the run holds too many changes to record another") : refuse(404, "Agent run is not live");
  }
  return Response.json({ ok: true, recorded: true, runId, canvasId: body.canvasId, pending: run.changes?.length ?? 0 }, { headers: noStore });
}

export type CanvasPlan =
  | { ok: true; update: Uint8Array | null; restored: string[]; reparented: string[]; alreadyRestored: number }
  | { ok: false; conflicts: UndoConflict[] };

/**
 * Replays each removal's inverse, newest first, on a scratch copy of `doc`. Later removals can depend on earlier
 * ones (a member removed before its section), so they are replayed in order rather than checked one by one against
 * the live document. Returns the single update that takes `doc` to the restored state, or every conflict.
 */
export function planCanvasRestore(doc: Y.Doc, changes: readonly ParsedCanvasChange[], resolveItem: (id: string) => LayerSourceItem | null): CanvasPlan {
  const scratch = createCanvasDoc();
  try {
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
    const conflicts: UndoConflict[] = [], restored: string[] = [], reparented: string[] = [];
    let alreadyRestored = 0;
    for (const { inverse } of [...changes].reverse()) {
      const out = restoreRemovedNodes(scratch, inverse, SERVER, { gate: { resolveItem } });
      if (out.status === "refused") { conflicts.push(...out.conflicts.map((c) => canvasConflict(c.code, c.id, c.detail))); break; }
      if (out.status === "already-restored") alreadyRestored++;
      else { restored.push(...out.restored); reparented.push(...out.reparented); }
    }
    if (conflicts.length) return { ok: false, conflicts: conflicts.slice(0, 200) };
    return { ok: true, update: restored.length || reparented.length ? Y.encodeStateAsUpdate(scratch, Y.encodeStateVector(doc)) : null, restored, reparented, alreadyRestored };
  } finally { scratch.destroy(); }
}

/** Resolves a node's item as the sync gate will, reading the store the caller passes (inside its transaction). */
export const canvasItemResolver = (store: Store) => (id: string): LayerSourceItem | null => findItem(id, store) as LayerSourceItem | null;

export class CanvasUnavailableError extends Error {
  constructor(readonly code: "canvas-grant-unavailable" | "canvas-unreachable", message: string) { super(message); this.name = "CanvasUnavailableError"; }
}

export type CanvasGrant = { documentName: string; token: string };

/**
 * The authority an undo opens the receipt's canvas with. Open mode uses the open grant. Google mode uses the signed-in
 * person's own live session, exactly as /api/canvases/[canvasId]/sync-grant does for their tab: the canvas must be
 * a live canvas of the request's workspace, and mintSyncGrant checks the session and the membership. A run's
 * credential never undoes. Throws CanvasUnavailableError("canvas-grant-unavailable") when no grant can be minted.
 */
export function receiptCanvasGrant(req: Request, canvasId: string): () => CanvasGrant {
  if (readAuthConfig().mode === "open") return () => grantOrRefuse(() => openCanvasPeerGrant(canvasId));
  const actor = requestContext(req);
  if (actor.credentialKind !== "session") throw new CanvasUnavailableError("canvas-grant-unavailable", "only a signed-in person can undo canvas changes");
  const scope = requestStoreScope(req);
  return () => {
    getStore(scope).assertCanvasReference(canvasId);
    return grantOrRefuse(() => sessionCanvasPeerGrant({ workspaceId: scope.workspaceId, userId: scope.userId, sessionId: actor.sessionId }, canvasId));
  };
}
function grantOrRefuse(mint: () => CanvasGrant): CanvasGrant {
  try { return mint(); } catch (e) {
    if (e instanceof CanvasPeerError) throw new CanvasUnavailableError("canvas-grant-unavailable", "no canvas grant could be issued for this undo; nothing was undone");
    throw e;
  }
}

/** Opens the canvas with a fresh grant, runs `fn` on the synced document, and waits for the server to confirm. */
export async function withGrantedCanvas<T>(grant: () => CanvasGrant, fn: (doc: Y.Doc) => T): Promise<T> {
  const g = grant();
  try { return await withCanvasPeer(g.documentName, fn, { token: g.token }); }
  catch (e) {
    if (e instanceof CanvasPeerError) throw new CanvasUnavailableError("canvas-unreachable", `the canvas did not confirm the restore (${e.message})`);
    throw e;
  }
}
