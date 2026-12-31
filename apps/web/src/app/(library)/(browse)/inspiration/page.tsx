import { pageStoreScope } from "@/lib/auth/page-context";
import { Inspiration } from "@/inspiration/Inspiration";
import { listInspiration } from "@/inspiration/server/service";

export const dynamic = "force-dynamic";
export const metadata = { title: "Inspiration" };

export default async function InspirationPage() {
  return <Inspiration first={listInspiration(await pageStoreScope("self"))} />;
}
