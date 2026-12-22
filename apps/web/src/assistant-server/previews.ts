import type { Store } from "@stash/data";
import { z } from "zod";
import { itemPreview } from "@/agent-server/view";
import { findItem } from "@/library/server/catalog";

/**
 * Downscaled still previews for an outside assistant that holds previews:read. Sizes are bounded so one reply,
 * base64 and JSON included, stays well under the library MCP's 4 MB reply cap.
 */
export const PREVIEW_SIZES = {
  small: { side: 384, maxBytes: 120_000, perCall: 12 },
  large: { side: 1024, maxBytes: 600_000, perCall: 3 },
} as const;
export const PREVIEW_CALL_BYTES = 2_400_000;
export const PreviewsInputSchema = z.strictObject({
  ids: z.array(z.string().min(1).max(200)).min(1).max(PREVIEW_SIZES.small.perCall),
  size: z.enum(["small", "large"]).optional(),
}).superRefine((v, ctx) => {
  const size = v.size ?? "small";
  if (v.ids.length > PREVIEW_SIZES[size].perCall) ctx.addIssue({ code: "custom", path: ["ids"], message: `at most ${PREVIEW_SIZES[size].perCall} ids for ${size} previews` });
  if (new Set(v.ids).size !== v.ids.length) ctx.addIssue({ code: "custom", path: ["ids"], message: "an id is listed twice" });
});
export type PreviewImage = { id: string; width: number; height: number; mimeType: "image/jpeg" | "image/png"; data: string };

export async function buildPreviews(store: Store, ids: readonly string[], size: keyof typeof PREVIEW_SIZES, signal?: AbortSignal) {
  const spec = PREVIEW_SIZES[size], images: PreviewImage[] = [], skipped: { id: string; reason: string }[] = [];
  let total = 0;
  for (const id of ids) {
    const item = findItem(id, store);
    if (!item) { skipped.push({ id, reason: "unknown item" }); continue; }
    const got = await itemPreview(item, store, spec, signal);
    if ("skip" in got) { skipped.push({ id, reason: got.skip }); continue; }
    if (total + got.bytes > PREVIEW_CALL_BYTES) { skipped.push({ id, reason: "the byte cap for one call is reached; ask for it in another call" }); continue; }
    total += got.bytes;
    images.push({ id, width: got.width, height: got.height, mimeType: got.mimeType, data: got.data });
  }
  return { images, skipped };
}
