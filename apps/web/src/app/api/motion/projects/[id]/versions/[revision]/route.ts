import { motionRoute, NO_STORE, revisionOf } from "@/agent-server/motion/http";
import { readVersion } from "@/agent-server/motion/projects";
import { requestStoreScope, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/motion/projects/[id]/versions/[revision]";
export const GET = motionRoute(path, "GET", async (req, { params }: { params: Promise<{ id: string; revision: string }> }) => {
  const { id, revision } = await params;
  return Response.json(readVersion(requestStoreScope(req), id, revisionOf(revision)), { headers: NO_STORE });
});
export const OPTIONS = scopedOptions(path);
