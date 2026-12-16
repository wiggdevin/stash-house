import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/** POST /api/assistant/pair/cancel `{pairId, verifier}`: `setup` gave up; no token will be issued. 410 already closed;
 * 403 wrong verifier; 404 unknown (or a Saver pair). */
import { z } from "zod";
import { badInput, guarded, notFound, readJson } from "@/library/server/http";
import { rejectNonAssistantCaller } from "@/assistant-server/guard";
import { cancelPair } from "@/ext-server/pairing";

export const dynamic = "force-dynamic";
const Body = z.strictObject({ pairId: z.string().regex(/^pr_[a-f0-9]{32}$/), verifier: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/) });

async function handlePOST(req: Request) {
  const denied = rejectNonAssistantCaller(req);
  if (denied) return denied;
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  switch (cancelPair(parsed.data.pairId, parsed.data.verifier, Date.now(), "assistant")) {
    case 200:
      return Response.json({ status: "cancelled" });
    case 403:
      return Response.json({ error: "forbidden: wrong verifier" }, { status: 403 });
    case 404:
      return notFound("unknown pairing request");
    case 410:
      return Response.json({ error: "pairing request is closed" }, { status: 410 });
  }
}

const POST = guarded(handlePOST);
const scopedPOST = scopedRoute("/api/assistant/pair/cancel", "POST", POST);
export { scopedPOST as POST };
export const OPTIONS = scopedOptions("/api/assistant/pair/cancel");
