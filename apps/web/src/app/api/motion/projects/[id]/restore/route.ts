import { z } from "zod";
import { motionRoute, NO_STORE, parseBody } from "@/agent-server/motion/http";
import { restoreProject } from "@/agent-server/motion/projects";
import { requestStoreScope, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/motion/projects/[id]/restore";
/** With `baseRevision` the restore is refused when the project has moved on since the person last saw it. */
const Body = z.strictObject({ revision: z.number().int().min(1), baseRevision: z.number().int().min(0).optional() });
export const POST = motionRoute(path, "POST", async (req, { params }: { params: Promise<{ id: string }> }) => {
  const { revision, baseRevision } = await parseBody(req, Body);
  return Response.json(restoreProject(requestStoreScope(req), (await params).id, revision, baseRevision), { status: 201, headers: NO_STORE });
});
export const OPTIONS = scopedOptions(path);
