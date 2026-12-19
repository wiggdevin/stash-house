import { z } from "zod";
import { scopedOptions } from "@/lib/api-kit";
import { ASSISTANT_READ_SCOPES } from "@/assistant-server/guard";
import { rejectNotAssistantPage } from "@/assistant-server/page-guard";
import { pairDecideRoute, PairId } from "@/ext-server/pair-routes";

export const dynamic = "force-dynamic";
const path = "/api/assistant/pair/decide";
export const POST = pairDecideRoute(
  path,
  "assistant",
  rejectNotAssistantPage,
  z.strictObject({ pairId: PairId, approve: z.boolean(), allowSaves: z.boolean() }),
  (d) => [...ASSISTANT_READ_SCOPES, ...(d.allowSaves ? ["saves:create"] : [])],
);
export const OPTIONS = scopedOptions(path);
