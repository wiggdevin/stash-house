import { z } from "zod";
import { motionRoute, NO_STORE, parseBody } from "@/agent-server/motion/http";
import { addLook, removeLook } from "@/agent-server/motion/projects";
import { MotionVideoError } from "@/agent-server/motion/sources";
import { readUploadForm } from "@/app/api/uploads/store-upload";
import { requestStoreScope, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/motion/projects/[id]/looks";
type Ctx = { params: Promise<{ id: string }> };
/** Pictures that show how a project should look. Both answers are the pictures it has now. */
export const POST = motionRoute(path, "POST", async (req, { params }: Ctx) => {
  const picture = await readUploadForm(req);
  if (picture instanceof Response) return picture;
  try { return Response.json({ looks: await addLook(requestStoreScope(req), (await params).id, picture) }, { status: 201, headers: NO_STORE }); }
  catch (e) { if (e instanceof MotionVideoError) return Response.json({ error: e.message, code: e.code }, { status: 415, headers: NO_STORE }); throw e; }
});
export const DELETE = motionRoute(path, "DELETE", async (req, { params }: Ctx) =>
  Response.json({ looks: removeLook(requestStoreScope(req), (await params).id, (await parseBody(req, z.strictObject({ look: z.string().max(80) }))).look) }, { headers: NO_STORE }));
export const OPTIONS = scopedOptions(path);
