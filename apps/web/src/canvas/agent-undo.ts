import { appPath } from "@stash/schema";
import type * as Y from "yjs";

/**
 * Where this person's agent runs sit in their own undo order. The agent's writes arrive as remote updates, which the
 * UndoManager does not track, so a finished run that only changed this canvas is remembered beside it: Undo takes the
 * run while nothing of the person's own has been done since. Only runs started from this page are remembered.
 */
export const AGENT_RUN_EVENT = "stash:agent-run";
export type AgentRunNotice = { canvasId: string; run: number } & ({ phase: "start" | "end" } | { phase: "receipt"; receiptId: string; canvas: string | null });

export function createAgentUndo(um: Y.UndoManager) {
  const marks: { receiptId: string; top: unknown }[] = [], runs = new Map<number, unknown>();
  let undone: { top: unknown } | null = null;
  return {
    start(run: number) { um.stopCapturing(); runs.set(run, um.undoStack.at(-1)); },
    /** `receiptId` null: the run changed more than this canvas, so older runs are no longer the newest change either. */
    receipt(run: number, receiptId: string | null) {
      if (!runs.has(run)) return;
      // An edit of the person's own during the run leaves no telling which came last: their own undo goes first.
      if (receiptId === null || um.undoStack.at(-1) !== runs.get(run)) { marks.length = 0; return; }
      um.stopCapturing(); um.clear(false, true);
      marks.push({ receiptId, top: um.undoStack.at(-1) }); undone = null;
    },
    end(run: number) { runs.delete(run); },
    /** The run that Undo takes now, or null when the person's own stack is next (or a run is still going). */
    next(): string | null {
      const mark = marks.at(-1);
      return !runs.size && mark && um.undoStack.at(-1) === mark.top ? mark.receiptId : null;
    },
    drop(receiptId: string) { const i = marks.findIndex((m) => m.receiptId === receiptId); if (i >= 0) marks.splice(i, 1); },
    /** Undo just took a run: a change of its own, so the redo stack goes, and Redo has nothing to give back for it. */
    took(receiptId: string) { this.drop(receiptId); um.stopCapturing(); um.clear(false, true); undone = { top: um.undoStack.at(-1) }; },
    noRedo: () => !!undone && !um.redoStack.length && um.undoStack.at(-1) === undone.top,
  };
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
