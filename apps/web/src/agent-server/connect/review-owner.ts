import type { ReviewAction, ReviewPreview } from "@/contracts/frame-review";
import { ownOrigin } from "@/library/server/export/errors";
import { assertReviewCurrent, renderReviewFrame } from "@/agent-server/connect/review-frame";
import { claimPreview, discardPreview, endReview, listReviews, reserveRender, reviewsEnabled, revokeRecipient, storePreview } from "./review-grants";
import { requireOwnerScope } from "./setup-plan";
import { ConnectError } from "./shared";

const MAX_IMAGE_CHARS = 12 * 1024 * 1024, BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function checkRender(out: { revision: string; image: ReviewPreview["image"] }) {
  const { revision, image } = out ?? {};
  const ok = typeof revision === "string" && revision.length > 0 && revision.length <= 128 && image?.mimeType === "image/jpeg"
    && Number.isInteger(image.width) && Number.isInteger(image.height) && image.width > 0 && image.height > 0
    && typeof image.data === "string" && image.data.length > 0 && image.data.length <= MAX_IMAGE_CHARS && BASE64.test(image.data);
  if (!ok) throw new ConnectError(502, "The frame could not be rendered");
  return { revision, image: { mimeType: image.mimeType, width: image.width, height: image.height, data: image.data } };
}

export async function reviewOwner(req: Request, owner: string, input: ReviewAction): Promise<unknown> {
  if (!reviewsEnabled()) throw new ConnectError(403, "Frame review is available only in the personal app");
  const scope = requireOwnerScope(req);
  if (input.action === "reviewPreview") {
    const release = reserveRender(owner);
    try {
      const out = checkRender(await renderReviewFrame({ canvasId: input.canvasId, frameId: input.frameId, scope, origin: ownOrigin(req), signal: req.signal }));
      if (req.signal.aborted) throw new ConnectError(409, "Preview cancelled");
      return { preview: storePreview(owner, scope, { canvasId: input.canvasId, frameId: input.frameId, ...out }) };
    } finally { release(); }
  }
  if (input.action === "reviewShare") {
    const claim = claimPreview(owner, scope, input.previewId);
    try { await assertReviewCurrent({ canvasId: claim.canvasId, frameId: claim.frameId, scope, origin: ownOrigin(req), signal: req.signal }, claim.revision); return claim.commit(input.label, input.recipients, req.signal); }
    finally { claim.finish(); }
  }
  return input.action === "reviewDiscard" ? discardPreview(owner, input.previewId)
    : input.action === "reviewList" ? listReviews(owner)
    : input.action === "reviewRevoke" ? revokeRecipient(owner, input.reviewId, input.recipientId) : endReview(owner, input.reviewId);
}
