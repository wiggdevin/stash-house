import { getStore } from "@stash/data";
import { InboxPageSchema } from "@stash/schema";
import { pageStoreScope } from "@/lib/auth/page-context";
import { Inbox } from "@/library/Inbox";
import { inboxPage } from "@/library/server/inbox";

export const dynamic = "force-dynamic";
export const metadata = { title: "Inbox" };

export default async function InboxPage() {
  const store = getStore(await pageStoreScope());
  // Parsed as the client parses the API's answer, so both start from the same shape.
  return <Inbox first={InboxPageSchema.parse(inboxPage(store, { limit: 100 }))} />;
}
