import { readAuthConfig } from "@/lib/auth/config";
import { pageStoreScope } from "@/lib/auth/page-context";
import { MotionStudio } from "@/motion-ui/MotionStudio";

export default async function StudioPage({ params }: { params: Promise<{ id: string }> }) {
  if (readAuthConfig().mode === "google") await pageStoreScope("operator");
  const { id } = await params;
  return <MotionStudio key={id} id={id} />;
}
