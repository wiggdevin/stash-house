import * as Y from "yjs";
import { captureNodes, nodeEditIds, nodeEditInverse, revertNodeEdit, supersededEdits, type EditSkip, type NodeEditInverse } from "@stash/doc";
import { currentCanvas, flushed, origin } from "./maker/http";
import { cancelRemoval } from "./removal-budget";
import { isOutsideAgent } from "./room";
import type { ToolContext } from "./tools";

type Doc = Y.Doc;
const NODE_MAX = 500; // the change schema's bound on nodeIds
/** The edits this run made, kept so it can take them back before its receipt exists. Keyed on the run's budget object. */
const runEdits = new WeakMap<object, { inverse: NodeEditInverse; changeId: number | null; writer: string; clock: number }[]>();
/** Records go out one at a time, so the receipt holds edits in the order they were written. */
const sending = new WeakMap<object, Promise<unknown>>();

/** Puts an edit on the run's receipt (POST /agent/undo). Null when it could not be: the edit stands, without undo. */
async function post(ctx: ToolContext, canvasId: string, inverse: NodeEditInverse, clocks: Record<string, number>, label: string): Promise<number | null> {
  try {
    const res = await ctx.api("/agent/undo", {
      method: "POST",
      headers: { "content-type": "application/json", "x-stash-agent-run": ctx.config.runId },
      body: JSON.stringify({ record: { action: "edit_nodes", canvasId, inverse, clocks, label } }),
    });
    const body = (await res.json().catch(() => null)) as { recorded?: boolean; changeId?: number } | null;
    return res.ok && body?.recorded === true && Number.isSafeInteger(body.changeId) ? body.changeId! : null;
  } catch { return null; }
}

/**
 * Runs `write`, one synchronous change of `doc`, and records what it changed, with the values before and after, on
 * this run's receipt. The write's clock goes with it, so undo leaves out an edit the canvas never received. A paired
 * outside agent has no run that holds receipts, so nothing is recorded for it. `note` is added to the tool's result
 * when an edit that should be undoable could not be recorded.
 */
export async function recordedEdit<T>(ctx: ToolContext, doc: Doc, label: (n: number) => string, write: () => T): Promise<{ value: T; note: { undoRecorded?: false } }> {
  const scope = ctx.config.scope;
  if (scope.type !== "canvas" || !ctx.config.runId || isOutsideAgent(ctx)) return { value: write(), note: {} };
  const before = captureNodes(doc), was = Y.getState(doc.store, doc.clientID);
  let value: T | undefined, failed: { error: unknown } | undefined;
  try { value = write(); } catch (error) { failed = { error }; }
  const inverse = nodeEditInverse(before, captureNodes(doc)), clock = Y.getState(doc.store, doc.clientID), writer = String(doc.clientID);
  let recorded = true;
  if (inverse) {
    const n = nodeEditIds(inverse).length;
    const entry = { inverse, changeId: null as number | null, writer, clock };
    const held = runEdits.get(ctx.budget);
    if (held) held.push(entry); else runEdits.set(ctx.budget, [entry]);
    if (n <= NODE_MAX && clock > was) {
      const sent = (sending.get(ctx.budget) ?? Promise.resolve()).then(() => post(ctx, scope.canvasId, inverse, { [writer]: clock }, label(n)));
      sending.set(ctx.budget, sent);
      entry.changeId = await sent;
    }
    recorded = entry.changeId !== null;
  }
  if (failed) throw failed.error;
  return { value: value as T, note: recorded ? {} : { undoRecorded: false } };
}

/**
 * Takes back this run's own edits, newest first, before its receipt exists: only values it still holds are reverted.
 * Null when the run has made none.
 */
export async function revertRunEdits(ctx: ToolContext): Promise<{ reverted: string[]; removed: string[]; skipped: EditSkip[] } | null> {
  // a record still on its way has no id yet, and could not be retired
  await sending.get(ctx.budget);
  const held = runEdits.get(ctx.budget);
  if (!held?.length) return null;
  const doc = await currentCanvas(ctx), reverted = new Set<string>(), removed = new Set<string>(), skipped: EditSkip[] = [];
  // A write the sync server refused is not on the canvas: whatever matches it there is someone else's.
  const arrived = held.filter((e) => Y.getState(doc.store, Number(e.writer)) >= e.clock);
  const stale = supersededEdits(doc, arrived.map((e) => e.inverse));
  skipped.push(...stale.skipped);
  for (const { inverse } of [...arrived].reverse()) {
    const out = revertNodeEdit(doc, inverse, origin(ctx), stale.blocked);
    out.reverted.forEach((id) => reverted.add(id));
    out.removed.forEach((id) => removed.add(id));
    skipped.push(...out.skipped);
  }
  const result = await flushed(ctx, { reverted: [...reverted], removed: [...removed], skipped: skipped.slice(0, 50) }, doc);
  // Off the receipt once the canvas holds the revert: left on it, undo could later write the old value over someone
  // who has since set the value this run had written.
  // forgotten only once the canvas holds the revert: a refused one can be asked for again
  runEdits.delete(ctx.budget);
  for (const { changeId } of held) await cancelRemoval(ctx, changeId);
  return result;
}
