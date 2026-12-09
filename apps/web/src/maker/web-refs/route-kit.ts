/** Shared bits of the /api/web-references routes. */
import { MAKER_RUN_CAPS, WEB_REF_MAX, WEB_REF_SET_ID } from "@stash/schema";
import {getIdentityStore,takeAgentRunSearch} from "@stash/data";
import { AgentHttpError, errorResponse } from "@/agent-server/errors";
import { WebRefError } from "./service";

/** Path params of a result route, or a 404 error. */
export function resultParams(setId: string, index: string): { setId: string; index: number } {
  const i = /^\d{1,2}$/.test(index) ? Number(index) : NaN;
  if (!WEB_REF_SET_ID.test(setId)) throw new WebRefError(404, "unknown result set");
  if (!(i >= 0 && i < WEB_REF_MAX)) throw new WebRefError(404, "no such result");
  return { setId, index: i };
}

export function webRefError(e: unknown): Response {
  if (e instanceof WebRefError) return Response.json({ error: e.message }, { status: e.status });
  return errorResponse(e);
}

const COUNTS = Symbol.for("stash.web-refs.run-searches");
/** Searches per live run, counted on the server as well as in the MCP server (a second gate). */
export function takeRunSearch(runId: string): void {
  if(process.env.STASH_AUTH_MODE==="google"){
    if(!takeAgentRunSearch(getIdentityStore(),runId,MAKER_RUN_CAPS.webSearches))throw new AgentHttpError(429,"run search budget exhausted");
    return;
  }
  const g = globalThis as { [COUNTS]?: Map<string, number> };
  const counts = (g[COUNTS] ??= new Map());
  const used = counts.get(runId) ?? 0;
  if (used >= MAKER_RUN_CAPS.webSearches) throw new AgentHttpError(429, `this run may search web references at most ${MAKER_RUN_CAPS.webSearches} times`);
  if (counts.size > 500) counts.clear();
  counts.set(runId, used + 1);
}
