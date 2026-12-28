import { z } from "zod";
import { motionRoute, NO_STORE, parseBody } from "@/agent-server/motion/http";
import { undoProject } from "@/agent-server/motion/projects";
import { requestStoreScope, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/motion/projects/[id]/undo";
const Body = z.strictObject({ baseRevision: z.number().int().min(0) });
export const POST = motionRoute(path, "POST", async (req, { params }: { params: Promise<{ id: string }> }) => {
  const { baseRevision } = await parseBody(req, Body);
  return Response.json(undoProject(requestStoreScope(req), (await params).id, baseRevision), { status: 201, headers: NO_STORE });
});
export const OPTIONS = scopedOptions(path);
