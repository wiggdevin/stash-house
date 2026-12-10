import { readAuthConfig } from "@/lib/auth/config";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/** POST /api/ext/pair/start: the Saver asks to pair. `{clientName, browser, challenge=sha256(verifier) base64url}` →
 * `{pairId, userCode, approveUrl, expiresAt}` (201). The person approves on /connect-extension. 5 starts a minute. */
import { z } from "zod";
import { badInput, guarded, readJson } from "@/library/server/http";
import { rejectNonExtension } from "@/ext-server/guard";
import { startPair } from "@/ext-server/pairing";

export const dynamic = "force-dynamic";
const Body = z.strictObject({
  clientName: z.string().trim().min(1).max(60),
  browser: z.enum(["chrome", "edge", "brave", "chromium"]),
  challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

async function handlePOST(req: Request) {
  const denied = rejectNonExtension(req);
  if (denied) return denied;
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const out = startPair(parsed.data);
  if (!out.ok) return Response.json({ error: "too many pairing requests; wait a minute" }, { status: 429 });
  const { pair } = out;
  const cfg = readAuthConfig();
  const base = cfg.mode === "open" && cfg.remote?.host === req.headers.get("host") ? cfg.remote.origin! : req.url;
  const approveUrl = new URL("/connect-extension", base).toString();
  return Response.json({ pairId: pair.id, userCode: pair.userCode, approveUrl, expiresAt: new Date(pair.expiresAt).toISOString() }, { status: 201 });
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/ext/pair/start", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/ext/pair/start");
