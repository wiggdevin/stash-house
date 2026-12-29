import { appPath } from "@stash/schema";
import * as Y from "yjs";

/**
 * Where this person's agent runs sit in their own undo order. The agent's writes arrive as remote updates, which the
 * UndoManager does not track, so a finished run that only changed this canvas is remembered beside it: Undo takes the
 * run while nothing of the person's own has been done since. Only runs started from this page are remembered.
 */
export const AGENT_RUN_EVENT = "stash:agent-run";
export type AgentRunNotice = { canvasId: string; run: number } & ({ phase: "start" | "end" | "reset" } | { phase: "receipt"; receiptId: string; canvas: string | null });

export function createAgentUndo(um: Y.UndoManager) {
  const marks: { receiptId: string; top: unknown }[] = [], runs = new Map<number, unknown>();
  let undone: { top: unknown } | null = null;
  return {
    start(run: number) { um.stopCapturing(); runs.set(run, um.undoStack.at(-1)); keepOwnValues(um); },
    /** `receiptId` null: the run changed more than this canvas, so older runs are no longer the newest change either. */
    receipt(run: number, receiptId: string | null) {
      if (!runs.has(run)) return;
      // An edit of the person's own during the run leaves no telling which came last: their own undo goes first.
      if (receiptId === null || um.undoStack.at(-1) !== runs.get(run)) { marks.length = 0; return; }
      um.stopCapturing(); um.clear(false, true);
      marks.push({ receiptId, top: um.undoStack.at(-1) }); undone = null;
    },
    end(run: number) { runs.delete(run); },
    /** A run undid another in the chat: which change is the newest is no longer known, so no run is offered. */
    reset() { marks.length = 0; },
    /** The run that Undo takes now, or null when the person's own stack is next (or a run is still going). */
    next(): string | null {
      const mark = marks.at(-1);
      return !runs.size && mark && um.undoStack.at(-1) === mark.top ? mark.receiptId : null;
    },
    /** A run is still going and an earlier one is next: taking the person's own step now would jump the order. */
    waiting: () => runs.size > 0 && marks.length > 0 && um.undoStack.at(-1) === marks.at(-1)!.top,
    /** A run sits under the newest step, so a press on that step must not carry on past it. */
    barrier: () => marks.some((m) => m.top === um.undoStack.at(-2)),
    drop(receiptId: string) { const i = marks.findIndex((m) => m.receiptId === receiptId); if (i >= 0) marks.splice(i, 1); },
    /** Undo just took a run: a change of its own, so the redo stack goes, and Redo has nothing to give back for it. */
    took(receiptId: string) { this.drop(receiptId); um.stopCapturing(); um.clear(false, true); undone = { top: um.undoStack.at(-1) }; },
    noRedo: () => !!undone && !um.redoStack.length && um.undoStack.at(-1) === undone.top,
  };
}

const same = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const x = a as Record<string, unknown>, y = b as Record<string, unknown>, keys = Object.keys(x);
  return keys.length === Object.keys(y).length && keys.every((k) => Object.hasOwn(y, k) && same(x[k], y[k]));
};

/** Keeps what the person's steps wrote readable once the agent writes over it, so undoStep can compare values. */
function keepOwnValues(um: Y.UndoManager): void {
  um.doc.transact((tr) => {
    for (const step of um.undoStack) Y.iterateDeletedStructs(tr, step.insertions, (s) => { if (s instanceof Y.Item) s.keep = true; });
  });
}

/** True when every field the step wrote holds the value the step left there, whoever wrote it last. */
function stepHolds(um: Y.UndoManager, step: Y.UndoManager["undoStack"][number]): boolean {
  const left = new Map<Y.AbstractType<unknown>, Map<string, Y.Item | null>>(), created = new Set<Y.Item>();
  let readable = true;
  um.doc.transact((tr) => {
    const note = (s: unknown, inserted: boolean) => {
      if (!(s instanceof Y.Item) || s.parentSub === null) return;
      const parent = s.parent as Y.AbstractType<unknown>;
      if (parent._item && created.has(parent._item)) return;
      const keys = left.get(parent) ?? new Map<string, Y.Item | null>();
      left.set(parent, keys);
      // The last value of a run of writes to one key is the one no later write of this step follows.
      if (inserted) { if (!(s.right && Y.isDeleted(step.insertions, s.right.id))) keys.set(s.parentSub, s); }
      else if (!keys.has(s.parentSub)) keys.set(s.parentSub, null);
    };
    Y.iterateDeletedStructs(tr, step.insertions, (s) => { if (s instanceof Y.Item) created.add(s); });
    Y.iterateDeletedStructs(tr, step.insertions, (s) => note(s, true));
    Y.iterateDeletedStructs(tr, step.deletions, (s) => note(s, false));
  });
  for (const [parent, keys] of left) for (const [key, item] of keys) {
    const now = parent._map.get(key), current = now && !now.deleted ? now : null;
    if (item === current) continue;
    if (!item || !current || item.content instanceof Y.ContentType || !(item.content instanceof Y.ContentAny || item.content instanceof Y.ContentString)) readable = false;
    else if (!same(item.content.getContent()[0], current.content.getContent()[0])) readable = false;
  }
  return readable;
}

/**
 * One Undo of the person's own newest step. Yjs skips a field someone else wrote over, so after the agent's change to
 * it was undone (the same value, written by the server) their own earlier step would do nothing. When every field
 * still holds what that step left, it is taken back; otherwise Yjs's rule stands and nothing newer is overwritten.
 */
export function undoStep(um: Y.UndoManager, barrier = false): void {
  const top = um.undoStack.at(-1), holds = !!top && stepHolds(um, top);
  if (top && (holds || barrier)) {
    // alone on the stack, so the looser rule never reaches a step that was not checked
    const older = um.undoStack.splice(0, um.undoStack.length - 1);
    let done: unknown = null;
    um.ignoreRemoteMapChanges = holds;
    try { done = um.undo(); } finally { um.ignoreRemoteMapChanges = false; um.undoStack.unshift(...older); }
    if (done || barrier) return;
  }
  um.undo();
}

/** Undoes one run's receipt, as the chat's own Undo control does. "kept": try again later. */
export async function undoAgentRun(receiptId: string): Promise<{ state: "undone" | "refused" | "kept"; summary?: string; notice: string | null }> {
  try {
    const res = await fetch(appPath("/api/agent/undo"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ receiptId }) });
    const body = (await res.json().catch(() => null)) as { undone?: boolean; partial?: boolean; retryable?: boolean; summary?: string; error?: string } | null;
    if (res.ok && body && body.undone !== false) return { state: "undone", summary: body.summary, notice: body.partial ? `Undo: ${body.summary}` : null };
    return { state: body?.retryable || res.status >= 500 ? "kept" : "refused", notice: `Undo: ${body?.error || body?.summary || "the agent's change could not be undone"}` };
  } catch {
    return { state: "kept", notice: "Undo: could not reach the server" };
  }
}
