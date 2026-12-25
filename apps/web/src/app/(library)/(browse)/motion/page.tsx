import { linksOn } from "@/agent-server/motion/sources";
import { MotionHome } from "@/motion-ui/MotionHome";

export default async function MotionPage({ searchParams }: { searchParams: Promise<{ item?: string | string[] }> }) {
  const { item } = await searchParams;
  return <MotionHome item={typeof item === "string" ? item : undefined} links={linksOn()} />;
}
