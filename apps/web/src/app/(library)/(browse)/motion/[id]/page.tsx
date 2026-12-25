import { MotionStudio } from "@/motion-ui/MotionStudio";

export default async function StudioPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <MotionStudio key={id} id={id} />;
}
