import * as Y from "yjs";
import type { Doc } from "yjs";
import { CanvasWriteRefused, ToolError } from "./errors";
import { flushed } from "./maker/http";
import { clipError } from "./place-outcomes";
import type { ToolContext } from "./tools";

// A run's removal budget counts what reached the canvas. A removal the sync server refused, or one its reloaded copy
// shows never arrived, is given back; one it stored stays charged; one it has neither confirmed nor refused stays
// charged until the server's copy shows which (settleRemovals).

export const clientsOf = (doc: Doc) => Y.decodeStateVector(Y.encodeStateVector(doc));
export const unsyncedError = (e: unknown) => clipError(e instanceof Error ? e.message : String(e));

export function postAgentUndo(ctx: ToolContext, body: unknown): Promise<Response> {
  return ctx.api("/agent/undo", {
    method: "POST",
    headers: { "content-type": "application/json", "x-stash-agent-run": ctx.config.runId },
    body: JSON.stringify(body),
  });
}

/**
 * Takes back a change recorded on this run's receipt. True when the receipt no longer holds it: the server cleared it,
 * or has no such record. A removal that was never applied can ignore a false: its clocks are never held, so undo skips it.
 */
export async function cancelRemoval(ctx: ToolContext, changeId: number | null): Promise<boolean> {
  if (changeId === null || ctx.config.scope.type !== "canvas") return true;
  try {
    const res = await postAgentUndo(ctx, { cancel: { canvasId: ctx.config.scope.canvasId, changeId } });
    await res.body?.cancel().catch(() => {});
    return res.ok || res.status === 404;
  } catch { return false; }
}

/**
 * A removal the sync server neither confirmed nor refused before the flush gave up: it may still be stored or refused,
 * so its charge stays on the run's budget until the server's copy settles it (settleRemovals). Kept per run budget, the
 * one the charge is on. `writer` wrote the removal in `copy` and reached `clock` with it: a recorded removal's own
 * writer, or the copy's client id for one written straight to the canvas. Yjs stores a client's writes in order and the
 * server stores an update whole or not at all, so the server's copy reaching that clock means the removal is there.
 * `changeId` is the undo record to cancel when it never applied (null when there is none).
 */
type Unsettled = { copy: Doc; writer: number; clock: number; n: number; changeId: number | null; settling?: Promise<void> };
const unsettledRemovals = new WeakMap<ToolContext["budget"], Unsettled[]>();
export function keepUnsettled(ctx: ToolContext, u: Omit<Unsettled, "settling">): void {
  let open = unsettledRemovals.get(ctx.budget);
  if (!open) unsettledRemovals.set(ctx.budget, (open = []));
  open.push(u);
}
function unsettledNote(ctx: ToolContext): string {
  const n = (unsettledRemovals.get(ctx.budget) ?? []).reduce((sum, u) => sum + u.n, 0);
  return n ? `; ${n} of them ${n === 1 ? "is" : "are"} in a removal the sync server has not confirmed or refused yet, counted until the canvas shows whether it applied` : "";
}
/** The refusal for a call that needs more removals than `left`. */
export const removalLimit = (ctx: ToolContext, left: number) => `this run may remove at most ${ctx.config.maxRemovals} nodes (${left} left)${unsettledNote(ctx)}`;
/**
 * Whether removals the sync server had not answered wait to be settled (settleRemovals). Checked before awaiting the
 * settlement, so a call with none to settle reserves its budget in the turn it starts, where a call that starts while
 * it waits sees the reservation.
 */
export const hasUnsettled = (ctx: ToolContext): boolean => !!unsettledRemovals.get(ctx.budget)?.length;
/**
 * Settles each unsettled removal from the sync server's copy of the canvas. On the copy the removal was written to, the
 * server confirming everything this peer sent means it was stored. A copy reloaded since (after a refusal or a dropped
 * connection) came from the server, so the removal's writer clock there says whether it applied. Applied keeps the
 * charge; never applied gives it back and cancels the record; still unknown keeps both for the next call.
 */
export async function settleRemovals(ctx: ToolContext): Promise<void> {
  const open = unsettledRemovals.get(ctx.budget) ?? [];
  await Promise.all([...open].map((u) => (u.settling ??= (async () => {
    let held: boolean | null;
    if (ctx.canvas === u.copy) {
      try { await ctx.flush?.(); held = ctx.flush ? true : null; } catch (e) { held = e instanceof CanvasWriteRefused ? await serverHolds(ctx, u.writer, u.clock) : null; }
    } else held = await serverHolds(ctx, u.writer, u.clock);
    if (held === null || !open.includes(u)) return;
    open.splice(open.indexOf(u), 1);
    if (held) return;
    ctx.budget.removals = Math.max(0, ctx.budget.removals - u.n);
    await cancelRemoval(ctx, u.changeId);
  })().finally(() => { delete u.settling; }))));
}
/**
 * Whether the sync server's copy of the canvas holds `writer` at `clock`, read through a reloaded peer (ready() reloads a
 * peer whose write was refused); null when that copy cannot be read.
 */
export async function serverHolds(ctx: ToolContext, writer: number, clock: number): Promise<boolean | null> {
  if (!ctx.ready) return null;
  try { await ctx.ready(); } catch { return null; }
  return ctx.canvas ? (clientsOf(ctx.canvas).get(writer) ?? 0) >= clock : null;
}

/**
 * A removal written straight to the live canvas, with no undo record (a paired outside agent's remove_nodes, a live
 * panel's removal): call it right after the write, with `taken` the nodes it removed and `before` the copy's own clock
 * before it. The removal is charged, and confirmed on `doc`, the copy it was written to (ToolContext.flush):
 * - stored: `out`, charged;
 * - refused by the sync server, or not in its copy reloaded after the connection dropped (the peer never resends a
 *   removal it has not seen confirmed): never applied, so the charge is given back and the call says nothing was removed;
 * - neither confirmed nor refused: it may still be stored or refused, so it stays charged until the server's copy shows
 *   which (settleRemovals), and the call says so.
 */
export async function confirmDirectRemoval<T>(ctx: ToolContext, doc: Doc, before: number, taken: number, out: T): Promise<T> {
  ctx.budget.removals += taken;
  const writer = doc.clientID, clock = clientsOf(doc).get(writer) ?? 0;
  try { return await flushed(ctx, out, doc); } catch (e) {
    if (!taken || clock <= before) throw e; // nothing removed, or nothing the canvas can show
    if (e instanceof CanvasWriteRefused) {
      ctx.budget.removals = Math.max(0, ctx.budget.removals - taken);
      throw new CanvasWriteRefused(e.reason, `nothing was removed: ${e.message}`);
    }
    keepUnsettled(ctx, { copy: doc, writer, clock, n: taken, changeId: null });
    throw new ToolError(`the removal was sent, but the sync server has neither confirmed nor refused it (${unsyncedError(e)}), so it may not be on the canvas; look at the canvas before you remove anything else. Until the canvas shows whether it applied, it counts against this run's removals`);
  }
}
