import { scopedOptions } from "@/lib/api-kit";
import { rejectNonAssistantCaller } from "@/assistant-server/guard";
import { pairCancelRoute } from "@/ext-server/pair-routes";

export const dynamic = "force-dynamic";
const path = "/api/assistant/pair/cancel";
export const POST = pairCancelRoute(path, "assistant", rejectNonAssistantCaller);
export const OPTIONS = scopedOptions(path);
