import { scopedOptions } from "@/lib/api-kit";
import { rejectNonAssistantCaller } from "@/assistant-server/guard";
import { pairStartRoute } from "@/ext-server/pair-routes";

export const dynamic = "force-dynamic";
const path = "/api/assistant/pair/start";
export const POST = pairStartRoute(path, "assistant", rejectNonAssistantCaller);
export const OPTIONS = scopedOptions(path);
