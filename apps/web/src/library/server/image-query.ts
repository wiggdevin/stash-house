import type { StoreScope } from "@stash/schema";
import { defaultQueryFeatureLookup, getQueryFeatures, type ImageFeatures } from "@/insights-server/query";
import { expiredBody } from "@/ephemeral/media";
import { ephemeralQueryLookup } from "@/insights-server/query-ephemeral";

defaultQueryFeatureLookup(ephemeralQueryLookup);

/**
 * An `imageQueryId` on a listing, resolved to the analysed features of the query picture (this workspace and user
 * only), or the response the client gets instead:
 * - 202 `{status:"pending", code:"pending"}` with Retry-After: analysis is still running; ask again.
 * - 410 `{code:"expired"}`: unknown, another user's, or expired (one answer for all three, so a handle of someone
 *   else is never confirmed); search with the image again.
 * - 404 `{code:"not_found"}`: only when no image service is registered at all.
 * - 422 `{code:"unreadable_image"}`: the picture could not be decoded.
 */
export function resolveImageQuery(scope: StoreScope, imageQueryId: string): { ok: true; features: ImageFeatures } | { ok: false; res: Response } {
  const r = getQueryFeatures(scope, scope.userId, imageQueryId), noStore = { "cache-control": "no-store" };
  if (r === "pending") return { ok: false, res: Response.json({ status: "pending", code: "pending", error: "The image is still being analysed; try again shortly." }, { status: 202, headers: { ...noStore, "retry-after": "1" } }) };
  if (r === "expired") return { ok: false, res: Response.json(expiredBody(), { status: 410, headers: noStore }) };
  if (r === "failed") return { ok: false, res: Response.json({ error: "The image could not be read.", code: "unreadable_image" }, { status: 422, headers: noStore }) };
  if (r === null) return { ok: false, res: Response.json({ error: "unknown image query", code: "not_found" }, { status: 404, headers: noStore }) };
  return { ok: true, features: r };
}
