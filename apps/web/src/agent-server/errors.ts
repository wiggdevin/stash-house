import { isStoreAccessError, storeAccessMessage } from "@stash/data";
import type { GenErrorCode } from "@stash/schema";
import { isRequestScopeError, requestScopeMessage } from "@/lib/auth/errors";

export class AgentHttpError extends Error {
  constructor(readonly status: number, message: string, readonly code: GenErrorCode | null = null, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

export function errorResponse(e: unknown): Response {
  if (e instanceof AgentHttpError) return Response.json({ error: e.message, code: e.code, ...e.extra }, { status: e.status });
  if (isRequestScopeError(e)) return Response.json({ error: requestScopeMessage(e.status) }, { status: e.status });
  if (isStoreAccessError(e)) return Response.json({ error: storeAccessMessage(e.status) }, { status: e.status });
  console.error("[agent] internal error:", e instanceof Error ? e.name : typeof e);
  return Response.json({ error: "internal error", code: "internal" }, { status: 500 });
}

export const AGENT_RUN_HEADER = "x-stash-agent-run";
const RUN_ID_RE = /^r_[0-9a-f]{32}$/;

export function agentRunOf(req: Request): string | undefined {
  const v = req.headers.get(AGENT_RUN_HEADER);
  if (v === null) return undefined;
  if (!RUN_ID_RE.test(v)) throw new AgentHttpError(403, "bad agent run id");
  return v;
}
