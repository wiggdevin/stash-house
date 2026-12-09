import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/** POST /api/ext/pair/decide `{pairId, approve}`: Approve or Deny on /connect-extension. Only the app's own page. */
import { z } from "zod";
import { badInput, guarded, notFound, readJson } from "@/library/server/http";
import { rejectNotOwnPage } from "@/ext-server/page-guard";
import { decidePair } from "@/ext-server/pairing";

export const dynamic = "force-dynamic";
const Body = z.strictObject({ pairId: z.string().regex(/^pr_[a-f0-9]{32}$/), approve: z.boolean() });

async function handlePOST(req: Request) {
  const denied = rejectNotOwnPage(req);
  if (denied) return denied;
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const status = decidePair(parsed.data.pairId, parsed.data.approve);
  if (status === 404) return notFound("unknown pairing request");
  if (status === 410) return Response.json({ error: "pairing request is closed" }, { status: 410 });
  return Response.json({ ok: true });
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/ext/pair/decide", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/ext/pair/decide");
