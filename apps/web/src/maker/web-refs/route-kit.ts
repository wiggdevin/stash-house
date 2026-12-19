import { getIdentityStore, takeAgentRunSearch } from "@stash/data";
import { MAKER_RUN_CAPS, WEB_REF_MAX, WEB_REF_SET_ID } from "@stash/schema";
import { AgentHttpError, errorResponse } from "@/agent-server/errors";
import { WebRefError } from "./service";

export function resultParams(setId: string, index: string): { setId: string; index: number } {
  const i = /^\d{1,2}$/.test(index) ? Number(index) : NaN;
  if (!WEB_REF_SET_ID.test(setId)) throw new WebRefError(404, "unknown result set");
  if (!(i >= 0 && i < WEB_REF_MAX)) throw new WebRefError(404, "no such result");
  return { setId, index: i };
}

export const webRefError = (e: unknown): Response =>
  e instanceof WebRefError ? Response.json({ error: e.message }, { status: e.status }) : errorResponse(e);

const COUNTS = Symbol.for("stash.web-refs.run-searches");
export function takeRunSearch(runId: string): void {
  if (process.env.STASH_AUTH_MODE === "google") {
    if (!takeAgentRunSearch(getIdentityStore(), runId, MAKER_RUN_CAPS.webSearches)) throw new AgentHttpError(429, "run search budget exhausted");
    return;
  }
  const counts = ((globalThis as { [COUNTS]?: Map<string, number> })[COUNTS] ??= new Map());
  const used = counts.get(runId) ?? 0;
  if (used >= MAKER_RUN_CAPS.webSearches) throw new AgentHttpError(429, `this run may search web references at most ${MAKER_RUN_CAPS.webSearches} times`);
  if (counts.size > 500) counts.clear();
  counts.set(runId, used + 1);
}
