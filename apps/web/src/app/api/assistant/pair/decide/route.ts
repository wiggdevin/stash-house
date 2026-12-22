import { z } from "zod";
import { scopedOptions } from "@/lib/api-kit";
import { ASSISTANT_BOARD_SCOPE, ASSISTANT_PREVIEW_SCOPE, ASSISTANT_READ_SCOPES } from "@/assistant-server/guard";
import { rejectNotAssistantPage } from "@/assistant-server/page-guard";
import { pairDecideRoute, PairId } from "@/ext-server/pair-routes";

export const dynamic = "force-dynamic";
const path = "/api/assistant/pair/decide";
export const POST = pairDecideRoute(
  path,
  "assistant",
  rejectNotAssistantPage,
  // allowPreviews and allowBoards are separate, opt-in grants; a page that does not send them grants exactly what it did before.
  z.strictObject({ pairId: PairId, approve: z.boolean(), allowSaves: z.boolean(), allowPreviews: z.boolean().optional(), allowBoards: z.boolean().optional() }),
  (d) => [...ASSISTANT_READ_SCOPES, ...(d.allowSaves ? ["saves:create"] : []), ...(d.allowPreviews ? [ASSISTANT_PREVIEW_SCOPE] : []), ...(d.allowBoards ? [ASSISTANT_BOARD_SCOPE] : [])],
);
export const OPTIONS = scopedOptions(path);
