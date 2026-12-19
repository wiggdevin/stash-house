import { scopedOptions } from "@/lib/api-kit";
import { rejectNonAssistantCaller } from "@/assistant-server/guard";
import { pairPollRoute } from "@/ext-server/pair-routes";

export const dynamic = "force-dynamic";
const path = "/api/assistant/pair/poll";
export const POST = pairPollRoute(path, "assistant", rejectNonAssistantCaller, true);
export const OPTIONS = scopedOptions(path);
