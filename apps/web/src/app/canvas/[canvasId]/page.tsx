import { readAuthConfig } from "@/lib/auth/config";
import { pageStoreScope } from "@/lib/auth/page-context";
import { notFound } from "next/navigation";
import { CanvasHost } from "@/canvas/CanvasHost";
import { CANVAS_ID_RE } from "@/canvas/recent";

export default async function CanvasPage({ params }: { params: Promise<{ canvasId: string }> }) {
  if (readAuthConfig().mode === "google") await pageStoreScope("fenced-4");
  const { canvasId } = await params;
  // The sync server refuses any other doc name; a bad id would otherwise sit on "connecting" forever.
  if (!CANVAS_ID_RE.test(canvasId)) notFound();
  return <CanvasHost canvasId={canvasId} />;
}
