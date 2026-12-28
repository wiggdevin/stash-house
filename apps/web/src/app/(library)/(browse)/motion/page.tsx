import { linksOn } from "@/agent-server/motion/sources";
import { readAuthConfig } from "@/lib/auth/config";
import { pageStoreScope } from "@/lib/auth/page-context";
import { MotionHome } from "@/motion-ui/MotionHome";

export default async function MotionPage({ searchParams }: { searchParams: Promise<{ item?: string | string[] }> }) {
  if (readAuthConfig().mode === "google") await pageStoreScope("operator");
  const { item } = await searchParams;
  return <MotionHome item={typeof item === "string" ? item : undefined} links={linksOn()} />;
}
