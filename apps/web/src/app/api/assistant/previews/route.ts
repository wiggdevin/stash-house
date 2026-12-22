import { parseJson, scopedOptions } from "@/lib/api-kit";
import { ASSISTANT_LIMITS, ASSISTANT_PREVIEW_SCOPE, assistantRoute, takeAssistantQuota } from "@/assistant-server/guard";
import { returnQuota } from "@/assistant-server/ledger";
import { buildPreviews, PreviewsInputSchema } from "@/assistant-server/previews";

export const dynamic = "force-dynamic";
const path = "/api/assistant/previews";
/** Downscaled still previews of library items, for connections approved to see previews. Each image counts once. */
export const POST = assistantRoute(path, "POST", ASSISTANT_PREVIEW_SCOPE, "view_previews", async ({ credential, store }, req) => {
  const parsed = await parseJson(req, PreviewsInputSchema, 16_384);
  if (!parsed.ok) return parsed.res;
  const { ids, size = "small" } = parsed.data;
  // The refund goes back to the day this was taken, even when the call ends after midnight UTC.
  const takenAt = new Date(), refused = takeAssistantQuota(store, credential, "previews", ASSISTANT_LIMITS.previewsPerDay, ids.length, takenAt);
  if (refused) return refused;
  let served = 0;
  try {
    const out = await buildPreviews(store, ids, size, req.signal);
    served = out.images.length;
    return Response.json({ size, ...out });
  } finally { returnQuota(store, credential.id, "previews", ids.length - served, takenAt); }
});
export const OPTIONS = scopedOptions(path);
