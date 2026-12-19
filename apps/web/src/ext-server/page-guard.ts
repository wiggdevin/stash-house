import { rejectForeignCaller } from "@/library/server/http";

export function rejectNotOwnPage(req: Request): Response | null {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const site = req.headers.get("sec-fetch-site");
  if ((req.method !== "GET" && req.headers.get("origin") === null) || (site !== null && site !== "same-origin")) {
    return Response.json({ error: "forbidden: only the connect page can do this" }, { status: 403 });
  }
  return null;
}
