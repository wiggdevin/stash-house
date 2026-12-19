import { stopLoop } from "@/agent-server/loop";
import { requestStoreScope } from "@/lib/auth/context";
import { apiRoute, scopedOptions } from "@/lib/api-kit";
import { notFound } from "@/library/server/http";

export const dynamic = "force-dynamic";
const path = "/api/agent/loop/[id]/stop";
export const POST = apiRoute(path, "POST", async (req, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  if (!/^l_[0-9a-f]{32}$/.test(id) || !stopLoop(requestStoreScope(req), id)) return notFound("design loop not found");
  return Response.json({ stopped: true }, { headers: { "cache-control": "no-store" } });
});
export const OPTIONS = scopedOptions(path);
