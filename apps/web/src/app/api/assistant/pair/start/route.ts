import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/** POST /api/assistant/pair/start: `stash-library-mcp setup` asks to connect. `{clientName, challenge=sha256(verifier)
 * base64url}` → `{pairId, userCode, approveUrl, expiresAt}` (201). The owner approves on /connect-assistant. 5 starts a
 * minute (shared with the Saver). Open mode and loopback only; no browser headers. */
import { z } from "zod";
import { badInput, guarded, readJson } from "@/library/server/http";
import { rejectNonAssistantCaller } from "@/assistant-server/guard";
import { startPair } from "@/ext-server/pairing";

export const dynamic = "force-dynamic";
const Body = z.strictObject({ clientName: z.string().trim().min(1).max(60), challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });

async function handlePOST(req: Request) {
  const denied = rejectNonAssistantCaller(req);
  if (denied) return denied;
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const out = startPair({ clientName: parsed.data.clientName, browser: "", challenge: parsed.data.challenge, kind: "assistant", storeScope: requestStoreScope(req) });
  if (!out.ok) return Response.json({ error: "too many pairing requests; wait a minute" }, { status: 429 });
  const { pair } = out;
  const approveUrl = new URL(`/connect-assistant?pair=${pair.id}`, req.url).toString();
  return Response.json({ pairId: pair.id, userCode: pair.userCode, approveUrl, expiresAt: new Date(pair.expiresAt).toISOString() }, { status: 201, headers: { "cache-control": "no-store" } });
}

const POST = guarded(handlePOST);
const scopedPOST = scopedRoute("/api/assistant/pair/start", "POST", POST);
export { scopedPOST as POST };
export const OPTIONS = scopedOptions("/api/assistant/pair/start");
