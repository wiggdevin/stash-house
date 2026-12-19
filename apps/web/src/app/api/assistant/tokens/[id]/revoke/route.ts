import { scopedOptions } from "@/lib/api-kit";
import { rejectNotAssistantPage } from "@/assistant-server/page-guard";
import { tokenRevokeRoute } from "@/ext-server/pair-routes";

export const dynamic = "force-dynamic";
const path = "/api/assistant/tokens/[id]/revoke";
export const POST = tokenRevokeRoute(path, "assistant", rejectNotAssistantPage, "unknown assistant connection");
export const OPTIONS = scopedOptions(path);
