import { MOTION_CALL_MAX_BYTES, MOTION_CREDENTIAL_HEADER, MOTION_RUN_HEADER, MotionCallRequestSchema, MotionCallResponseSchema } from "@stash/schema";
import { AgentHttpError } from "@/agent-server/errors";
import { motionCall } from "@/agent-server/motion/calls";
import { motionRoute, NO_STORE, readBody } from "@/agent-server/motion/http";
import { requestStoreScope, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/motion/call";
/** The motion MCP server's one route. The run and its credential come from headers, and every call is checked against the stored run. */
export const POST = motionRoute(path, "POST", async (req: Request) => {
  const runId = req.headers.get(MOTION_RUN_HEADER), token = req.headers.get(MOTION_CREDENTIAL_HEADER);
  if (!runId || !token) throw new AgentHttpError(401, "this route needs a motion run");
  const call = MotionCallRequestSchema.safeParse(await readBody(req, MOTION_CALL_MAX_BYTES));
  if (!call.success) throw new AgentHttpError(400, "bad motion call");
  const out = await motionCall(requestStoreScope(req), runId, token, call.data.tool, call.data.input, req.signal);
  return Response.json(MotionCallResponseSchema.parse(out), { headers: NO_STORE });
});
export const OPTIONS = scopedOptions(path);
