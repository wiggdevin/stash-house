import { MOTION_CALL_MAX_BYTES, MotionStudioEditSchema } from "@stash/schema";
import { z } from "zod";
import { motionRoute, NO_STORE, parseBody } from "@/agent-server/motion/http";
import { editProject } from "@/agent-server/motion/projects";
import { requestStoreScope, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/motion/projects/[id]/edit";
const Body = z.strictObject({ baseRevision: z.number().int().min(0), edit: MotionStudioEditSchema });
export const POST = motionRoute(path, "POST", async (req, { params }: { params: Promise<{ id: string }> }) => {
  const { baseRevision, edit } = await parseBody(req, Body, MOTION_CALL_MAX_BYTES);
  return Response.json(editProject(requestStoreScope(req), (await params).id, baseRevision, edit), { status: 201, headers: NO_STORE });
});
export const OPTIONS = scopedOptions(path);
