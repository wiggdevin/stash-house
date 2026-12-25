import { motionModels } from "@/agent-server/motion/surfaces";
import { apiRoute, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/motion/models";
export const GET = apiRoute(path, "GET", () => Response.json({ models: motionModels() }, { headers: { "cache-control": "no-store" } }));
export const OPTIONS = scopedOptions(path);
