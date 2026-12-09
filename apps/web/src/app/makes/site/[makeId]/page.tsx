import { readAuthConfig } from "@/lib/auth/config";
import { pageStoreScope } from "@/lib/auth/page-context";
import { MakeIdSchema } from "@stash/schema";
import { notFound } from "next/navigation";
import { SiteWorkspace } from "@/maker/site/SiteWorkspace";

/** Full-page site workspace (Maker-D): all three device frames side by side, the inspector and versions. */
export default async function SiteMakePage({ params }: { params: Promise<{ makeId: string }> }) {
  if (readAuthConfig().mode === "google") await pageStoreScope("fenced-6");
  const { makeId } = await params;
  if (!MakeIdSchema.safeParse(makeId).success) notFound();
  return <SiteWorkspace makeId={makeId} />;
}

export const metadata = { title: "Site" };
