import { LoopRequestSchema } from "@stash/schema";
import { LoopRefused, startLoop } from "@/agent-server/loop";
import { privateRequestOrigin, readAuthConfig } from "@/lib/auth/config";
import { ndjsonRefused, ndjsonStream, requestStoreScope, scopedOptions, scopedRoute, scopeOrStoreError } from "@/lib/api-kit";
import { isJsonRequest, readCapped, rejectForeignCaller } from "@/library/server/http";

export const dynamic = "force-dynamic";
const path = "/api/agent/loop";
export const POST = scopedRoute(path, "POST", async (req: Request) => {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  if (readAuthConfig().mode === "google") return ndjsonRefused(400, "a design loop is not available in this mode", "bad_input");
  if (!isJsonRequest(req)) return ndjsonRefused(415, "send the loop request as application/json", "bad_input");
  const raw = await readCapped(req, 64 * 1024);
  if (!raw) return ndjsonRefused(413, "the loop request is too large", "bad_input");
  let body: unknown = null;
  try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { /* handled below */ }
  const parsed = LoopRequestSchema.safeParse(body);
  if (!parsed.success) return ndjsonRefused(400, `bad loop request: ${parsed.error.issues.map((i) => `${i.path.join(".") || "body"} ${i.message}`).join("; ").slice(0, 300)}`, "bad_input");
  if (req.signal.aborted) return ndjsonRefused(499, "the client went away", "stopped");
  try {
    const loop = startLoop(requestStoreScope(req), parsed.data, { apiBase: privateRequestOrigin(req) });
    return ndjsonStream(req, loop.events, () => loop.stop(), { prime: true, headers: { "x-stash-loop-id": loop.loopId } });
  } catch (e) {
    if (e instanceof LoopRefused) return ndjsonRefused(e.status, e.message, e.code);
    return scopeOrStoreError(e) ?? (console.warn("[agent] loop failed", e instanceof Error ? e.name : ""), ndjsonRefused(500, "the design loop could not start", "agent_error"));
  }
});
export const OPTIONS = scopedOptions(path);
