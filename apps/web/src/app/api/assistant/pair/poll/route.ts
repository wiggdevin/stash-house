import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/** POST /api/assistant/pair/poll `{pairId, verifier}`: 202 pending; 200 `{token, tokenId, scopes, expiresAt}` once after
 * approval, made from the pairing record only; 410 when denied, expired or collected; 403 for a wrong verifier. */
import { z } from "zod";
import { badInput, guarded, notFound, readJson } from "@/library/server/http";
import { rejectNonAssistantCaller } from "@/assistant-server/guard";
import { pollPair } from "@/ext-server/pairing";

export const dynamic = "force-dynamic";
const Body = z.strictObject({ pairId: z.string().regex(/^pr_[a-f0-9]{32}$/), verifier: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/) });

async function handlePOST(req: Request) {
  const denied = rejectNonAssistantCaller(req);
  if (denied) return denied;
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const out = pollPair(requestStoreScope(req), parsed.data.pairId, parsed.data.verifier, Date.now(), "assistant");
  switch (out.status) {
    case 200:
      return Response.json({ token: out.token, tokenId: out.tokenId, scopes: out.scopes, expiresAt: out.expiresAt }, { headers: { "cache-control": "no-store" } });
    case 202:
      return Response.json({ status: "pending" }, { status: 202, headers: { "cache-control": "no-store" } });
    case 403:
      return Response.json({ error: "forbidden: wrong verifier" }, { status: 403 });
    case 404:
      return notFound("unknown pairing request");
    case 410:
      return Response.json({ error: "pairing request is closed" }, { status: 410 });
  }
}

const POST = guarded(handlePOST);
const scopedPOST = scopedRoute("/api/assistant/pair/poll", "POST", POST);
export { scopedPOST as POST };
export const OPTIONS = scopedOptions("/api/assistant/pair/poll");
