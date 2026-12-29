import * as Y from "yjs";
import { captureNodes, nodeEditIds, nodeEditInverse, type NodeEditInverse } from "@stash/doc";
import { cancelRemoval } from "./removal-budget";
import { isOutsideAgent } from "./room";
import type { ToolContext } from "./tools";

type Doc = Y.Doc;
const NODE_MAX = 500; // the change schema's bound on nodeIds
/** The records of frames this run added, by frame id, so one can come off the receipt. Keyed on the run's budget object. */
const addedFrames = new WeakMap<object, Map<string, number>>();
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
    let changeId: number | null = null;
    if (n <= NODE_MAX && clock > was) {
      const sent = (sending.get(ctx.budget) ?? Promise.resolve()).then(() => post(ctx, scope.canvasId, inverse, { [writer]: clock }, label(n)));
      sending.set(ctx.budget, sent);
      changeId = await sent;
    }
    recorded = changeId !== null;
    if (changeId !== null && !inverse.edited.length && inverse.added.length === 1) {
      const held = addedFrames.get(ctx.budget) ?? new Map<string, number>();
      addedFrames.set(ctx.budget, held.set(inverse.added[0]!.id, changeId));
    }
  }
  if (failed) throw failed.error;
  return { value: value as T, note: recorded ? {} : { undoRecorded: false } };
}

const CLEAR_TRIES = 3;
/**
 * Takes the record of a frame this run made off its receipt once a site is linked to it: undo never removes a frame
 * that holds a site, so that record could only ever be refused. Left on the receipt when the server does not clear it.
 */
export async function forgetAddedFrame(ctx: ToolContext, frameId: string): Promise<void> {
  await sending.get(ctx.budget);
  const held = addedFrames.get(ctx.budget), id = held?.get(frameId);
  if (id === undefined) return;
  for (let i = 0; i < CLEAR_TRIES; i++) if (await cancelRemoval(ctx, id)) { held!.delete(frameId); return; }
}
