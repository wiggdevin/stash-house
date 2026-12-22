import { restoreInboxItems } from "@stash/data";
import { InboxDismissInputSchema } from "@stash/schema";
import { jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";
import { smartRunRefusal } from "@/library/server/smart-routes";

const path = "/api/inbox/undismiss";
/** Undoes a dismissal: the items show in the inbox again (if still on no board). */
export const POST = jsonRoute(path, "POST", InboxDismissInputSchema, ({ itemIds }, req) =>
  smartRunRefusal(req) ?? Response.json({ restored: restoreInboxItems(storeOf(req), itemIds) }));
export const OPTIONS = scopedOptions(path);
