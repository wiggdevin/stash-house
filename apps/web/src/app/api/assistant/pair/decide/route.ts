import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/** POST /api/assistant/pair/decide `{pairId, approve, allowSaves}`: Approve or Deny on /connect-assistant. Only the
 * app's own page on loopback. `allowSaves` is the page's one switch; the grants are fixed here, never at poll. */
import { z } from "zod";
import { badInput, guarded, notFound, readJson } from "@/library/server/http";
import { rejectNotAssistantPage } from "@/assistant-server/page-guard";
import { ASSISTANT_READ_SCOPES } from "@/assistant-server/guard";
import { decidePair } from "@/ext-server/pairing";

export const dynamic = "force-dynamic";
const Body = z.strictObject({ pairId: z.string().regex(/^pr_[a-f0-9]{32}$/), approve: z.boolean(), allowSaves: z.boolean() });

async function handlePOST(req: Request) {
  const denied = rejectNotAssistantPage(req);
  if (denied) return denied;
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const grants = [...ASSISTANT_READ_SCOPES, ...(parsed.data.allowSaves ? ["saves:create"] : [])];
  const status = decidePair(parsed.data.pairId, parsed.data.approve, Date.now(), "assistant", grants);
  if (status === 404) return notFound("unknown pairing request");
  if (status === 410) return Response.json({ error: "pairing request is closed" }, { status: 410 });
  return Response.json({ ok: true });
}

const POST = guarded(handlePOST);
const scopedPOST = scopedRoute("/api/assistant/pair/decide", "POST", POST);
export { scopedPOST as POST };
export const OPTIONS = scopedOptions("/api/assistant/pair/decide");
