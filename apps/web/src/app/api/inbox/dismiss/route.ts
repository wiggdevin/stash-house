import { dismissInboxItems } from "@stash/data";
import { InboxDismissInputSchema } from "@stash/schema";
import { jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";
import { smartRunRefusal } from "@/library/server/smart-routes";

const path = "/api/inbox/dismiss";
/** Hides items from the inbox without deleting them. `dismissed` lists the ids hidden now (undo with /api/inbox/undismiss). */
export const POST = jsonRoute(path, "POST", InboxDismissInputSchema, ({ itemIds }, req) =>
  smartRunRefusal(req) ?? Response.json({ dismissed: dismissInboxItems(storeOf(req), itemIds) }));
export const OPTIONS = scopedOptions(path);
