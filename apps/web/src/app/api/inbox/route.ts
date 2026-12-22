import { InboxQuerySchema } from "@stash/schema";
import { apiRoute, parseQuery, scopedOptions, storeOf } from "@/lib/api-kit";
import { inboxPage } from "@/library/server/inbox";

export const dynamic = "force-dynamic";
const path = "/api/inbox";
/** Items on no user board, newest first, each with up to three suggested boards. `dismissed=1` lists the hidden ones. */
export const GET = apiRoute(path, "GET", (req) => {
  const q = parseQuery(req, InboxQuerySchema);
  return q.ok ? Response.json(inboxPage(storeOf(req), q.data), { headers: { "cache-control": "no-store" } }) : q.res;
});
export const OPTIONS = scopedOptions(path);
