/** Owner actions for frame review on POST /api/agent/connect. Personal open mode and the browser owner cookie only. */
import type { StoreScope } from "@stash/schema";
import type { ReviewAction, ReviewPreview } from "@/contracts/frame-review";
import { requestStoreScope } from "@/lib/auth/context";
import { ownOrigin } from "@/library/server/export/errors";
import { ConnectError } from "./broker";
import { assertReviewCurrent, renderReviewFrame } from "@/agent-server/connect/review-frame";
import {
  claimPreview, discardPreview, endReview, listReviews, reserveRender, reviewsEnabled, revokeRecipient, storePreview,
} from "./review-grants";

const MAX_IMAGE_CHARS = 12 * 1024 * 1024;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function ownerScope(req: Request): StoreScope {
  if (!reviewsEnabled()) throw new ConnectError(403, "Frame review is available only in the personal app");
  let scope;
  try { scope = requestStoreScope(req); } catch { throw new ConnectError(403, "Forbidden"); }
  if (scope.role !== "owner") throw new ConnectError(403, "Forbidden");
  return { workspaceId: scope.workspaceId, userId: scope.userId };
}

function checkRender(out: { revision: string; image: ReviewPreview["image"] }) {
  const { revision, image } = out ?? {};
  const ok = typeof revision === "string" && revision.length > 0 && revision.length <= 128 && image?.mimeType === "image/jpeg" &&
    Number.isInteger(image.width) && Number.isInteger(image.height) && image.width > 0 && image.height > 0 &&
    typeof image.data === "string" && image.data.length > 0 && image.data.length <= MAX_IMAGE_CHARS && BASE64.test(image.data);
  if (!ok) throw new ConnectError(502, "The frame could not be rendered");
  return { revision, image: { mimeType: image.mimeType, width: image.width, height: image.height, data: image.data } };
}

export async function reviewOwner(req: Request, owner: string, input: ReviewAction): Promise<unknown> {
  const scope = ownerScope(req);
  switch (input.action) {
    case "reviewPreview": {
      const release = reserveRender(owner);
      try {
        const frame = { canvasId: input.canvasId, frameId: input.frameId, scope, origin: ownOrigin(req), signal: req.signal };
        const out = checkRender(await renderReviewFrame(frame));
        // A cancelled request never stores the image: it is dropped with this scope.
        if (req.signal.aborted) throw new ConnectError(409, "Preview cancelled");
        return { preview: storePreview(owner, scope, { canvasId: input.canvasId, frameId: input.frameId, ...out }) };
      } finally { release(); }
    }
    case "reviewDiscard": return discardPreview(owner, input.previewId);
    case "reviewShare": {
      const claim = claimPreview(owner, scope, input.previewId);
      try {
        await assertReviewCurrent(
          { canvasId: claim.canvasId, frameId: claim.frameId, scope, origin: ownOrigin(req), signal: req.signal },
          claim.revision,
        );
        return claim.commit(input.label, input.recipients, req.signal);
      } finally { claim.finish(); }
    }
    case "reviewList": return listReviews(owner);
    case "reviewRevoke": return revokeRecipient(owner, input.reviewId, input.recipientId);
    case "reviewEnd": return endReview(owner, input.reviewId);
  }
}
