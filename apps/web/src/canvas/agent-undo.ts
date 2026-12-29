import { appPath } from "@stash/schema";
import type * as Y from "yjs";

/**
 * The agent runs this person can Undo from the keyboard. The agent's writes arrive as remote updates, which the
 * UndoManager does not track, so a finished run that only changed this canvas is remembered beside it. Undo takes it
 * only while the person has no step of their own to undo, so a run is never undone ahead of one. (A step of theirs that
 * someone else has since written over is skipped by Yjs itself, in every Undo here.) Only runs started from this page
 * are remembered.
 */
export const AGENT_RUN_EVENT = "stash:agent-run";
export type AgentRunNotice = { canvasId: string; run: number } & ({ phase: "start" | "end" | "reset" } | { phase: "receipt"; receiptId: string; canvas: string | null });

export function createAgentUndo(um: Y.UndoManager) {
  const marks: string[] = [], runs = new Set<number>();
  let undone = false;
  return {
    start(run: number) { um.stopCapturing(); runs.add(run); },
    /** `receiptId` null: the run changed more than this canvas, so older runs are no longer the newest change either. */
    receipt(run: number, receiptId: string | null) {
      if (!runs.has(run)) return;
      if (receiptId === null) marks.length = 0; else { marks.push(receiptId); undone = false; }
    },
    end(run: number) { runs.delete(run); },
    /** Which change is the newest is no longer known (a run was stopped, or undid another), so no run is offered. */
    reset() { marks.length = 0; },
    /** The run that Undo takes now, or null when the person's own stack is next (or a run is still going). */
    next: (): string | null => (!runs.size && !um.undoStack.length ? (marks.at(-1) ?? null) : null),
    drop(receiptId: string) { const i = marks.indexOf(receiptId); if (i >= 0) marks.splice(i, 1); },
    /** Undo just took a run. The person's own redo steps stay; the run itself has nothing to redo. */
    took(receiptId: string) { this.drop(receiptId); undone = true; },
    noRedo: () => undone && !um.redoStack.length && !um.undoStack.length,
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
