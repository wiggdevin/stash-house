import { ReviewToolError, type ReviewMcpHandlers, type ReviewSubmission } from "@stash/agent/remote";
import type { StoreScope } from "@stash/schema";
import { REVIEW_TTL_MS, type FrameReview, type ReviewPreview, type ReviewRecipient } from "@/contracts/frame-review";
import { bearerHash, clearTimers, ConnectError, dropFrom, enterGrantQueue, globalState, listOwned, makeToken, newId, ownEntry, pruneKept, scheduleRetained, sha256, sweepRetained, unref, type GrantQueue, type Timer } from "./shared";

const PREVIEW_TTL_MS = 5 * 60_000, KEEP_MS = 24 * 60 * 60_000, OWNER_PREVIEWS = 2, ALL_PREVIEWS = 16, OWNER_ACTIVE = 3, ALL_ACTIVE = 24, OWNER_KEPT = 10, ALL_KEPT = 128;

type Image = ReviewPreview["image"];
type Status = FrameReview["recipients"][number]["status"];
type Preview = { id: string; ownerHash: string; scopeKey: string; canvasId: string; frameId: string; revision: string; image: Image | null; expires: number; sharing: boolean; timer?: Timer };
type Grant = GrantQueue & { tokenHash: string };
type Recipient = ReviewRecipient & { id: string; status: Status; text: string | null; grant: Grant | null };
type Review = { id: string; ownerHash: string; canvasId: string; frameId: string; revision: string; label: string; created: number; expires: number; image: Image | null; recipients: Recipient[]; timer?: Timer };
type ReviewAccess = { review: Review; recipient: Recipient; grant: Grant };

const storeState = globalState("stash.v2.frame-reviews", () => ({ previews: new Map<string, Preview>(), rendering: new Map<string, number>(), reviews: new Map<string, Review>(), seq: 0 }));
const state = storeState.get, scopeKey = (scope: StoreScope) => `${scope.workspaceId}\u0000${scope.userId}`;
export const reviewsEnabled = () => process.env.STASH_AUTH_MODE === "open";
const dropPreview = (p: Preview) => { p.image = null; dropFrom(state().previews, p.id, p); }, forget = (r: Review) => dropFrom(state().reviews, r.id, r);
const active = (r: Review) => r.recipients.some((x) => x.status === "waiting");
const settle = (r: Review) => { if (!active(r)) r.image = null; };
const close = (r: Review, status: "expired" | "revoked") => { for (const x of r.recipients) if (x.status === "waiting") { x.status = status; x.grant = null; } settle(r); };
const sweep = () => {
  const now = Date.now();
  for (const p of state().previews.values()) if (p.expires <= now) dropPreview(p);
  sweepRetained(state().reviews, KEEP_MS, (r) => close(r, "expired"), forget);
};
const publicReview = (r: Review): FrameReview => ({ id: r.id, canvasId: r.canvasId, frameId: r.frameId, revision: r.revision, label: r.label, expires: r.expires, recipients: r.recipients.map(({ id, name, client, status, text }) => ({ id, name, client, status, text })) });

export function reserveRender(owner: string): () => void {
  sweep();
  const { previews, rendering } = state();
  const mine = [...previews.values()].filter((p) => p.ownerHash === owner).length + (rendering.get(owner) ?? 0);
  const all = previews.size + [...rendering.values()].reduce((a, b) => a + b, 0);
  if (mine >= OWNER_PREVIEWS || all >= ALL_PREVIEWS) throw new ConnectError(429, "Too many open previews; discard one first");
  rendering.set(owner, (rendering.get(owner) ?? 0) + 1);
  let done = false;
  return () => { if (!done) { done = true; const left = (rendering.get(owner) ?? 1) - 1; if (left > 0) rendering.set(owner, left); else rendering.delete(owner); } };
}

export function storePreview(owner: string, scope: StoreScope, input: { canvasId: string; frameId: string; revision: string; image: Image }): ReviewPreview {
  const p: Preview = { id: newId(), ownerHash: owner, scopeKey: scopeKey(scope), ...input, expires: Date.now() + PREVIEW_TTL_MS, sharing: false };
  p.timer = unref(setTimeout(() => dropPreview(p), PREVIEW_TTL_MS));
  state().previews.set(p.id, p);
  return { previewId: p.id, revision: p.revision, expires: p.expires, image: input.image };
}

export function discardPreview(owner: string, previewId: string) {
  const p = state().previews.get(previewId);
  if (p?.ownerHash === owner) dropPreview(p);
  return { discarded: true as const };
}

function checkReviewCaps(owner: string) {
  sweep();
  const liveReviews = [...state().reviews.values()].filter(active);
  if (liveReviews.filter((r) => r.ownerHash === owner).length >= OWNER_ACTIVE || liveReviews.length >= ALL_ACTIVE) throw new ConnectError(429, "Too many active reviews; end one first");
}

export function claimPreview(owner: string, scope: StoreScope, previewId: string) {
  checkReviewCaps(owner);
  const p = state().previews.get(previewId);
  if (!p || p.ownerHash !== owner || p.scopeKey !== scopeKey(scope) || !p.image) throw new ConnectError(404, "Preview not found or expired");
  if (p.sharing) throw new ConnectError(409, "This preview is already being shared");
  p.sharing = true;
  return {
    canvasId: p.canvasId, frameId: p.frameId, revision: p.revision,
    commit(label: string, recipients: ReviewRecipient[], signal: AbortSignal) {
      if (signal.aborted) throw new ConnectError(409, "Share cancelled; preview again");
      checkReviewCaps(owner);
      const now = Date.now();
      if (p.expires <= now) throw new ConnectError(409, "Preview expired; preview again");
      if (state().previews.get(p.id) !== p || !p.image) throw new ConnectError(409, "Preview was discarded; preview again");
      const invitations: { recipientId: string; token: string }[] = [];
      const rows: Recipient[] = recipients.map(({ name, client }) => {
        const token = makeToken(), id = newId();
        invitations.push({ recipientId: id, token });
        return { id, name, client, status: "waiting", text: null, grant: { tokenHash: sha256(token), requests: 0, calls: 0, queued: 0 } };
      });
      const r: Review = { id: newId(), ownerHash: p.ownerHash, canvasId: p.canvasId, frameId: p.frameId, revision: p.revision, label, created: ++state().seq, expires: now + REVIEW_TTL_MS, image: p.image, recipients: rows };
      p.image = null;
      scheduleRetained(r, REVIEW_TTL_MS, KEEP_MS, () => close(r, "expired"), () => forget(r));
      state().reviews.set(r.id, r);
      pruneKept(state().reviews, r.ownerHash, OWNER_KEPT, ALL_KEPT, active, forget);
      return { review: publicReview(r), invitations };
    },
    finish() { dropPreview(p); },
  };
}

export const listReviews = (owner: string) => (sweep(), { reviews: listOwned(state().reviews, owner, publicReview) });
const ownReview = (owner: string, reviewId: string) => (sweep(), ownEntry(state().reviews, owner, reviewId, "Review not found"));

export function revokeRecipient(owner: string, reviewId: string, recipientId: string) {
  const r = ownReview(owner, reviewId), x = r.recipients.find((row) => row.id === recipientId);
  if (!x) throw new ConnectError(404, "Reviewer not found");
  if (x.status === "waiting") { x.status = "revoked"; x.grant = null; }
  settle(r);
  return { review: publicReview(r) };
}

export function endReview(owner: string, reviewId: string) { const r = ownReview(owner, reviewId); close(r, "revoked"); return { review: publicReview(r) }; }

export function findReviewGrant(req: Request): ReviewAccess | null {
  const digest = reviewsEnabled() ? bearerHash(req) : null;
  if (!digest) return null;
  sweep();
  for (const review of state().reviews.values())
    for (const recipient of review.recipients)
      if (recipient.grant && recipient.status === "waiting" && recipient.grant.tokenHash === digest) return { review, recipient, grant: recipient.grant };
  return null;
}

const live = (a: ReviewAccess) => (sweep(), reviewsEnabled() && state().reviews.get(a.review.id) === a.review && a.recipient.grant === a.grant && a.recipient.status === "waiting" && a.review.expires > Date.now() && a.review.image !== null);

export async function beginReviewMcp(req: Request, a: ReviewAccess, isCall: boolean) {
  const release = await enterGrantQueue(req, a.grant, isCall, () => live(a));
  const check = () => { if (req.signal.aborted) throw new ReviewToolError("Request cancelled."); if (!live(a)) throw new ReviewToolError("This review has ended."); };
  const handlers: ReviewMcpHandlers = {
    read: () => (check(), { label: a.review.label, image: { mimeType: "image/jpeg", data: a.review.image!.data } }),
    submit(input: ReviewSubmission) {
      check();
      a.recipient.status = input.decision === "reply" ? "replied" : "declined";
      a.recipient.text = input.decision === "reply" ? input.text : null;
      a.recipient.grant = null; settle(a.review);
      return input.decision === "reply" ? "Your reply was sent privately. This review has ended for you." : "You declined. This review has ended for you.";
    },
  };
  return { release, handlers };
}

export function reviewStatsForTests() {
  const { previews, reviews, rendering } = state();
  return {
    previews: previews.size, reviews: reviews.size,
    previewImages: [...previews.values()].filter((p) => p.image).length, reviewImages: [...reviews.values()].filter((r) => r.image).length,
    rendering: [...rendering.values()].reduce((a, b) => a + b, 0),
    queued: [...reviews.values()].flatMap((r) => r.recipients).reduce((n, x) => n + (x.grant?.queued ?? 0), 0),
  };
}
export const simulateRestartForTests = () => storeState.reset((s) => clearTimers(s.previews.values(), s.reviews.values()));
