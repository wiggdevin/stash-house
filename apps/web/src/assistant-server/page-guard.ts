/**
 * The /connect-assistant page's own calls (decide, token list, token revoke): open mode, a loopback Host, then the
 * Saver's owner-page check (same-origin POST with Origin; Sec-Fetch-Site same-origin when sent). The remote open
 * host never reaches these (reviewed denials in remote-routes.ts), and this check refuses it again.
 */
import { openPlaceProblem } from "@stash/schema";
import { readAuthConfig } from "@/lib/auth/config";
import { rejectNotOwnPage } from "@/ext-server/page-guard";

export function rejectNotAssistantPage(req: Request): Response | null {
  if (readAuthConfig().mode !== "open") return Response.json({ error: "not found" }, { status: 404 });
  if (openPlaceProblem({}, { headers: req.headers }, "host")) return Response.json({ error: "forbidden: host is not loopback" }, { status: 403 });
  return rejectNotOwnPage(req);
}
