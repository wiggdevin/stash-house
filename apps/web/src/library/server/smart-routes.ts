import { isAgentChangeTooLargeError, isBoardDeletionError, isUndoConflictError, readSmartBoard, type Store } from "@stash/data";
import type { SmartBoardResponse } from "@stash/schema";
import { AGENT_RUN_HEADER } from "@/agent-server/errors";
import { findBoard } from "./catalog";
import { refreshSmartVector, smartState } from "./smart-boards";

/** How long a write waits for the local model to embed a semantic rule's text before answering `semantic: "pending"`. */
const EMBED_WAIT_MS = 4000;

/**
 * Smart boards, the inbox and owner board deletions keep their own records outside an agent run's typed changes, so a
 * run's undo could not reverse them. Runs are refused here (they keep the ordinary board tools) until they can be.
 */
export function smartRunRefusal(req: Request): Response | null {
  if (!req.headers.get(AGENT_RUN_HEADER)?.trim()) return null;
  return Response.json({ error: "assistant runs cannot make this change yet: it would have no undo on the run", code: "run_not_supported", changed: false }, { status: 409 });
}

export function smartBoardBody(store: Store, boardId: string): SmartBoardResponse {
  const rec = readSmartBoard(store, boardId)!, state = smartState(rec, store), board = findBoard(boardId, store)!;
  return { board, rule: state.rule!, pins: state.pins, excludes: state.excludes, semantic: state.semantic };
}

/** Embeds the rule's semantic text now if the model answers in time; otherwise the board reads as `pending` and retries on read. */
export async function embedSmartText(store: Store, boardId: string): Promise<void> {
  const job = refreshSmartVector(store, boardId).catch(() => false);
  await Promise.race([job, new Promise((r) => setTimeout(r, EMBED_WAIT_MS).unref?.())]);
}

export function boardDeletionError(e: unknown): Response {
  if (isBoardDeletionError(e)) return Response.json({ error: e.message, code: e.code, ...(e.impact ? { impact: e.impact } : {}) }, { status: e.status });
  if (isUndoConflictError(e)) return Response.json({ error: e.message, code: "conflict", conflicts: e.conflicts }, { status: 409 });
  if (isAgentChangeTooLargeError(e)) return Response.json({ error: e.message, code: "too_large" }, { status: 413 });
  throw e;
}
