import { pageStoreScope } from "@/lib/auth/page-context";
import { Inspiration } from "@/inspiration/Inspiration";
import { listInspiration } from "@/inspiration/server/service";

export const dynamic = "force-dynamic";
export const metadata = { title: "Inspiration" };

export default async function InspirationPage() {
  const scope = await pageStoreScope("self");
  let first: ReturnType<typeof listInspiration> | undefined;
  // A history that cannot be read (an unmigrated database) is the client's to ask for and report, with its retry.
  try { first = listInspiration(scope); } catch (error) { console.error("inspiration history not rendered", error); }
  return <Inspiration first={first} />;
}
