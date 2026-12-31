import { InboxQuerySchema } from "@stash/schema";
import { apiRoute, badInput, parseQuery, scopedOptions, storeOf } from "@/lib/api-kit";
import { inboxPage } from "@/library/server/inbox";

export const dynamic = "force-dynamic";
const path = "/api/inbox";
/**
 * Items on no user board, newest first, each with up to three suggested boards. `dismissed=1` lists the hidden ones.
 * `count=1` answers the totals only, for the nav.
 * `cursor` is the opaque `pageInfo.nextCursor` (the last entry shown), so dismissing as you go never skips an entry.
 */
export const GET = apiRoute(path, "GET", (req) => {
  const q = parseQuery(req, InboxQuerySchema);
  if (!q.ok) return q.res;
  const page = inboxPage(storeOf(req), q.data);
  return page ? Response.json(page, { headers: { "cache-control": "no-store" } }) : badInput("cursor must be a pageInfo.nextCursor from this endpoint; omit it for the first page");
});
export const OPTIONS = scopedOptions(path);
