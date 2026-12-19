// Canvas node removals in agent receipts: record them on the live run that removed the nodes, and restore them on
// undo through @stash/doc's guarded restore. The canvas half of an undo is planned on a scratch copy first, so a
// refusal never writes to the document, and the real document receives one update.
import type { Store } from "@stash/data";
import { createCanvasDoc, nodeRemovalInverseProblem, parseNodeRemovalInverse, restoreRemovedNodes, SERVER, type LayerSourceItem, type NodeRemovalInverse } from "@stash/doc";
import { CanvasAgentChangeSchema, parseAgentChange, type CanvasAgentChange, type UndoConflict, type UndoConflictCode } from "@stash/schema";
import * as Y from "yjs";
import { z } from "zod";
import { CanvasPeerError, openCanvasPeerGrant, runCanvasPeerGrant, withCanvasPeer } from "@/agent-server/canvas-peer";
import { AgentHttpError, agentRunOf } from "@/agent-server/errors";
import { liveRun, recordRunChange } from "@/agent-server/state";
import { requestStoreScope } from "@/lib/api-kit";
import { readAuthConfig } from "@/lib/auth/config";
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

/** A typed (v2) canvas change; everything else in a receipt is a store change, typed or legacy. */
export const isCanvasChange = (change: Record<string, unknown>): boolean => {
  const parsed = parseAgentChange(change);
  return parsed.version === 2 ? parsed.change.kind === "canvas" : parsed.version === "invalid" && change.kind === "canvas";
};

/** @stash/doc's restore conflicts, mapped onto the shared undo conflict codes; the doc code leads the message. */
const DOC_CONFLICT_CODES: Record<string, UndoConflictCode> = {
  "node-exists": "occupied", "frame-full": "occupied", "parent-missing": "dependency_missing", "member-missing": "missing",
  "parent-locked": "changed", "member-moved": "changed", "member-locked": "changed", invalid: "unsupported", rejected: "unsupported",
};
export const canvasConflict = (code: string, id: string, detail: string): UndoConflict => ({
  entity: "canvas_node", id: id.slice(0, 400), code: DOC_CONFLICT_CODES[code] ?? "unsupported", message: `${code}: ${detail}`.slice(0, 500),
});
const noStore = { "cache-control": "no-store" };
const refuse = (status: number, error: string) => Response.json({ ok: false, recorded: false, error }, { status, headers: noStore });

/**
 * POST /api/agent/undo {record}: adds one canvas removal to the caller's live run, so it lands in that run's receipt.
 * Only the run itself may record, for its own workspace, user and canvas.
 */
export function recordCanvasRemoval(req: Request, body: RecordBody["record"]): Response {
  let runId: string | undefined;
  try { runId = agentRunOf(req); } catch (e) { if (e instanceof AgentHttpError) return refuse(e.status, e.message); throw e; }
  if (!runId) return refuse(403, "only an agent run can record a canvas change");
  const run = liveRun(runId);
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
  const before = run.changes?.length ?? 0;
  const n = inverse.removed.length + inverse.cascaded.length;
  recordRunChange(runId, change.data satisfies CanvasAgentChange, body.label ?? `Removed ${n} canvas node${n === 1 ? "" : "s"}`);
  const pending = run.changes?.length ?? 0;
  if (pending <= before) return refuse(409, "the run holds too many changes to record another");
  return Response.json({ ok: true, recorded: true, runId, canvasId: body.canvasId, pending }, { headers: noStore });
}

export type CanvasPlan =
  | { ok: true; update: Uint8Array | null; restored: string[]; reparented: string[]; alreadyRestored: number }
  | { ok: false; conflicts: UndoConflict[] };

/**
 * Replays each removal's inverse, newest first, on a scratch copy of `doc`. Later removals can depend on earlier
 * ones (a member removed before its section), so they are replayed in order rather than checked one by one against
 * the live document. Returns the single update that takes `doc` to the restored state, or every conflict.
 */
export function planCanvasRestore(doc: Y.Doc, changes: readonly Record<string, unknown>[], resolveItem: (id: string) => LayerSourceItem | null): CanvasPlan {
  const scratch = createCanvasDoc();
  try {
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
    const conflicts: UndoConflict[] = [], restored: string[] = [], reparented: string[] = [];
    let alreadyRestored = 0;
    for (const change of [...changes].reverse()) {
      let inverse: NodeRemovalInverse;
      try { inverse = parseNodeRemovalInverse(change.inverse); }
      catch (e) { conflicts.push(canvasConflict("invalid", String(change.canvasId ?? ""), e instanceof Error ? e.message : "invalid removal")); continue; }
      if (conflicts.length) continue;
      const out = restoreRemovedNodes(scratch, inverse, SERVER, { gate: { resolveItem } });
      if (out.status === "refused") conflicts.push(...out.conflicts.map((c) => canvasConflict(c.code, c.id, c.detail)));
      else if (out.status === "already-restored") alreadyRestored++;
      else { restored.push(...out.restored); reparented.push(...out.reparented); }
    }
    if (conflicts.length) return { ok: false, conflicts };
    return { ok: true, update: restored.length || reparented.length ? Y.encodeStateAsUpdate(scratch, Y.encodeStateVector(doc)) : null, restored, reparented, alreadyRestored };
  } finally { scratch.destroy(); }
}

export const canvasItemResolver = (store: Store) => (id: string): LayerSourceItem | null => findItem(id, store) as LayerSourceItem | null;

export class CanvasUnavailableError extends Error {
  constructor(readonly code: "canvas-grant-unavailable" | "canvas-unreachable", message: string) { super(message); this.name = "CanvasUnavailableError"; }
}

/**
 * Opens the receipt's canvas for the undo. Open mode uses the open grant; Google mode can only reuse the run's own
 * grant while that run is live, so after the run ends the canvas half is refused whole (see "Needs integrator").
 */
export async function withReceiptCanvas<T>(canvasId: string, runId: string, fn: (doc: Y.Doc) => T): Promise<T> {
  let grant: { documentName: string; token: string };
  try {
    grant = readAuthConfig().mode === "open" ? openCanvasPeerGrant(canvasId) : runCanvasPeerGrant(runId, canvasId);
  } catch (e) {
    if (e instanceof CanvasPeerError) throw new CanvasUnavailableError("canvas-grant-unavailable", "this canvas can only be restored while its agent run is live; nothing was undone");
    throw e;
  }
  try { return await withCanvasPeer(grant.documentName, fn, { token: grant.token }); }
  catch (e) {
    if (e instanceof CanvasPeerError) throw new CanvasUnavailableError("canvas-unreachable", `the canvas did not confirm the restore (${e.message})`);
    throw e;
  }
}
