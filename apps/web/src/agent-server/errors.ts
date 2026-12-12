import { isStoreAccessError, storeAccessMessage } from "@stash/data";
/** A refusal with an HTTP status and (when it is a generation failure) a GenErrorCode. Messages are ours, safe to return. */
import type { GenErrorCode } from "@stash/schema";
import { isRequestScopeError, requestScopeMessage } from "@/lib/auth/errors";

export class AgentHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: GenErrorCode | null = null,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export function errorResponse(e: unknown): Response {
  if (e instanceof AgentHttpError) return Response.json({ error: e.message, code: e.code, ...e.extra }, { status: e.status });
  // A denied request scope keeps its own status (401 or 403) in every wrapper that ends here, as in guarded().
  if (isRequestScopeError(e)) return Response.json({ error: requestScopeMessage(e.status) }, { status: e.status });
  if (isStoreAccessError(e)) return Response.json({ error: storeAccessMessage(e.status) }, { status: e.status });
  console.error("[agent] internal error:", e instanceof Error ? e.name : typeof e);
  return Response.json({ error: "internal error", code: "internal" }, { status: 500 });
}

export const AGENT_RUN_HEADER = "x-stash-agent-run";
const RUN_ID_RE = /^r_[0-9a-f]{32}$/;

/** The chat run id a request carries, or undefined; a malformed header is refused (403), never ignored. */
export function agentRunOf(req: Request): string | undefined {
  const v = req.headers.get(AGENT_RUN_HEADER);
  if (v === null) return undefined;
  if (!RUN_ID_RE.test(v)) throw new AgentHttpError(403, "bad agent run id");
  return v;
}
