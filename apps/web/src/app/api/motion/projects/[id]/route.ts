import { motionRoute, NO_STORE } from "@/agent-server/motion/http";
import { openProject } from "@/agent-server/motion/projects";
import { requestStoreScope, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/motion/projects/[id]";
export const GET = motionRoute(path, "GET", async (req, { params }: { params: Promise<{ id: string }> }) => Response.json(openProject(requestStoreScope(req), (await params).id), { headers: NO_STORE }));
export const OPTIONS = scopedOptions(path);
