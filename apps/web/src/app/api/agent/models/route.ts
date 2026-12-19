import { agentModels } from "@/agent-server/models";
import { apiRoute, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/agent/models";
export const GET = apiRoute(path, "GET", () => Response.json({ models: agentModels() }, { headers: { "cache-control": "no-store" } }));
export const OPTIONS = scopedOptions(path);
