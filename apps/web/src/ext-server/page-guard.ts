/**
 * Approve, deny and revoke come only from the /connect-extension page itself: a same-origin POST from the app's own
 * loopback or configured HTTPS origin (roadmap "Settled design" 5: the loopback caller check, no browserOwner cookie). Browsers always send
 * Origin on POST, so a missing Origin is refused too: that blocks the extension (whose Origin is chrome-extension://)
 * and header-less callers from approving a pair.
 */
import { rejectForeignCaller } from "@/library/server/http";

export function rejectNotOwnPage(req: Request): Response | null {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const forbid = (why: string) => Response.json({ error: `forbidden: ${why}` }, { status: 403 });
  if (req.method !== "GET" && req.headers.get("origin") === null) return forbid("only the connect page can do this");
  const site = req.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return forbid("only the connect page can do this");
  return null;
}
