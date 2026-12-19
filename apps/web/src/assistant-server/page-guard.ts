import { openPlaceProblem } from "@stash/schema";
import { readAuthConfig } from "@/lib/auth/config";
import { rejectNotOwnPage } from "@/ext-server/page-guard";

export function rejectNotAssistantPage(req: Request): Response | null {
  if (readAuthConfig().mode !== "open") return Response.json({ error: "not found" }, { status: 404 });
  if (openPlaceProblem({}, { headers: req.headers }, "host")) return Response.json({ error: "forbidden: host is not loopback" }, { status: 403 });
  return rejectNotOwnPage(req);
}
