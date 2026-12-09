import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/** POST /api/ext/pair/cancel `{pairId, verifier}`: 200 closed (no token will be issued); 410 already closed;
 * 403 for a wrong verifier; 404 unknown. Called when the user presses Cancel in the extension while pairing. */
import { z } from "zod";
import { badInput, guarded, notFound, readJson } from "@/library/server/http";
import { rejectNonExtension } from "@/ext-server/guard";
import { cancelPair } from "@/ext-server/pairing";

export const dynamic = "force-dynamic";
const Body = z.strictObject({ pairId: z.string().regex(/^pr_[a-f0-9]{32}$/), verifier: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/) });

async function handlePOST(req: Request) {
  const denied = rejectNonExtension(req);
  if (denied) return denied;
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  switch (cancelPair(parsed.data.pairId, parsed.data.verifier)) {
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

const scopedPOST = scopedRoute("/api/ext/pair/cancel", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/ext/pair/cancel");
