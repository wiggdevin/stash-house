import { scopedOptions } from "@/lib/api-kit";
import { rejectNotAssistantPage } from "@/assistant-server/page-guard";
import { tokenListRoute } from "@/ext-server/pair-routes";

export const dynamic = "force-dynamic";
const path = "/api/assistant/tokens";
export const GET = tokenListRoute(path, "assistant", rejectNotAssistantPage);
export const OPTIONS = scopedOptions(path);
