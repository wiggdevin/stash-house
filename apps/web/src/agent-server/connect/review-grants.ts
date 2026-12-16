/**
 * Frame-review state: owner previews, reviews and invitation-only reviewer grants. In memory only, so a restart
 * ends every preview and review. Raw invitation tokens are never stored (SHA-256 only), logged or listed.
 * Kept apart from broker.ts so existing connections never see or reach a review, and a review never reaches them.
 */
import { createHash, randomBytes } from "node:crypto";
import { ReviewToolError, type ReviewMcpHandlers, type ReviewSubmission } from "@stash/agent/remote";
import type { StoreScope } from "@stash/schema";
import { REVIEW_TTL_MS, type FrameReview, type ReviewPreview, type ReviewRecipient } from "@/contracts/frame-review";
import { ConnectError } from "./broker";

export const PREVIEW_TTL_MS = 5 * 60_000;
/** Finished reviews stay listable for the owner cookie's lifetime after expiry, then are forgotten. */
const KEEP_MS = 24 * 60 * 60_000;
const OWNER_PREVIEWS = 2;
const ALL_PREVIEWS = 16;
const OWNER_ACTIVE_REVIEWS = 3;
const ALL_ACTIVE_REVIEWS = 24;
const OWNER_KEPT_REVIEWS = 10;
const ALL_KEPT_REVIEWS = 128;
const GRANT_QUEUE = 4;
const GRANT_REQUESTS = 40;
const GRANT_CALLS = 10;

type Image = ReviewPreview["image"];
type Status = FrameReview["recipients"][number]["status"];
type Preview = {
  id: string; ownerHash: string; scopeKey: string; canvasId: string; frameId: string; revision: string;
  image: Image | null; expires: number; sharing: boolean; timer?: ReturnType<typeof setTimeout>;
};
type Grant = { tokenHash: string; requests: number; calls: number; queued: number; tail?: Promise<void> };
type Recipient = ReviewRecipient & { id: string; status: Status; text: string | null; grant: Grant | null };
type Review = {
  id: string; ownerHash: string; canvasId: string; frameId: string; revision: string; label: string;
  created: number; expires: number; image: Image | null; recipients: Recipient[]; timer?: ReturnType<typeof setTimeout>;
};
type State = { previews: Map<string, Preview>; rendering: Map<string, number>; reviews: Map<string, Review>; seq: number };

const KEY = Symbol.for("stash.v2.frame-reviews");
const g = globalThis as typeof globalThis & { [KEY]?: State };
const state = (): State => (g[KEY] ??= { previews: new Map(), rendering: new Map(), reviews: new Map(), seq: 0 });
const newId = () => randomBytes(16).toString("hex");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const scopeKey = (scope: StoreScope) => `${scope.workspaceId}\u0000${scope.userId}`;
const unref = (t: ReturnType<typeof setTimeout>) => { (t as { unref?: () => void }).unref?.(); return t; };

/** Frame review runs only in the personal open mode; any other mode fails closed. */
export const reviewsEnabled = () => process.env.STASH_AUTH_MODE === "open";

function dropPreview(p: Preview) {
  if (p.timer) clearTimeout(p.timer);
  p.image = null;
  if (state().previews.get(p.id) === p) state().previews.delete(p.id);
}
/** Ends a review's remaining waiting grants with one status and releases the image once nobody can read it. */
function close(r: Review, status: "expired" | "revoked") {
  for (const x of r.recipients) if (x.status === "waiting") { x.status = status; x.grant = null; }
  settle(r);
}
function settle(r: Review) {
  if (!r.recipients.some(x => x.status === "waiting")) r.image = null;
}
function forget(r: Review) {
  if (r.timer) clearTimeout(r.timer);
  if (state().reviews.get(r.id) === r) state().reviews.delete(r.id);
}
function sweep() {
  const now = Date.now();
  for (const p of state().previews.values()) if (p.expires <= now) dropPreview(p);
  for (const r of state().reviews.values()) {
    if (r.expires + KEEP_MS <= now) forget(r);
    else if (r.expires <= now) close(r, "expired");
  }
}

export function publicReview(r: Review): FrameReview {
  return {
    id: r.id, canvasId: r.canvasId, frameId: r.frameId, revision: r.revision, label: r.label, expires: r.expires,
    recipients: r.recipients.map(({ id, name, client, status, text }) => ({ id, name, client, status, text })),
  };
}
const active = (r: Review) => r.recipients.some(x => x.status === "waiting");

// ---- Owner previews --------------------------------------------------------------------------------------------

/** Holds a render slot for the owner; the caller must call the returned release. */
export function reserveRender(owner: string): () => void {
  sweep();
  const { previews, rendering } = state();
  const mine = [...previews.values()].filter(p => p.ownerHash === owner).length + (rendering.get(owner) ?? 0);
  const all = previews.size + [...rendering.values()].reduce((a, b) => a + b, 0);
  if (mine >= OWNER_PREVIEWS || all >= ALL_PREVIEWS) throw new ConnectError(429, "Too many open previews; discard one first");
  rendering.set(owner, (rendering.get(owner) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return; done = true;
    const left = (rendering.get(owner) ?? 1) - 1;
    if (left > 0) rendering.set(owner, left); else rendering.delete(owner);
  };
}

export function storePreview(owner: string, scope: StoreScope, input: { canvasId: string; frameId: string; revision: string; image: Image }): ReviewPreview {
  const p: Preview = {
    id: newId(), ownerHash: owner, scopeKey: scopeKey(scope), canvasId: input.canvasId, frameId: input.frameId,
    revision: input.revision, image: input.image, expires: Date.now() + PREVIEW_TTL_MS, sharing: false,
  };
  // Fires even while a Share is rechecking: a stalled recheck never keeps the image or the slot.
  p.timer = unref(setTimeout(() => dropPreview(p), PREVIEW_TTL_MS));
  state().previews.set(p.id, p);
  return { previewId: p.id, revision: p.revision, expires: p.expires, image: input.image };
}

export function discardPreview(owner: string, previewId: string) {
  const p = state().previews.get(previewId);
  if (p && p.ownerHash === owner) dropPreview(p);
  return { discarded: true as const };
}

function checkReviewCaps(owner: string) {
  sweep();
  const live = [...state().reviews.values()].filter(active);
  if (live.filter(r => r.ownerHash === owner).length >= OWNER_ACTIVE_REVIEWS || live.length >= ALL_ACTIVE_REVIEWS) {
    throw new ConnectError(429, "Too many active reviews; end one first");
  }
}

/**
 * Claims a preview for one Share. Only one claim can ever succeed: a second Share, a Discard or expiry during the
 * recheck makes `commit` fail, and `finish` always removes the preview, so it is single use whatever the outcome.
 */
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
      checkReviewCaps(owner); // May expire and release the preview.
      const now = Date.now();
      if (p.expires <= now) throw new ConnectError(409, "Preview expired; preview again");
      if (state().previews.get(p.id) !== p || !p.image) throw new ConnectError(409, "Preview was discarded; preview again");
      return createReview(p, label, recipients, now);
    },
    finish() { dropPreview(p); },
  };
}

function createReview(p: Preview, label: string, recipients: ReviewRecipient[], now: number) {
  const invitations: { recipientId: string; token: string }[] = [];
  const rows: Recipient[] = recipients.map(({ name, client }) => {
    const token = randomBytes(32).toString("base64url");
    const row: Recipient = { id: newId(), name, client, status: "waiting", text: null,
      grant: { tokenHash: hash(token), requests: 0, calls: 0, queued: 0 } };
    invitations.push({ recipientId: row.id, token });
    return row;
  });
  const r: Review = {
    id: newId(), ownerHash: p.ownerHash, canvasId: p.canvasId, frameId: p.frameId, revision: p.revision, label,
    created: ++state().seq, expires: now + REVIEW_TTL_MS, image: p.image, recipients: rows,
  };
  p.image = null;
  r.timer = unref(setTimeout(() => {
    close(r, "expired");
    r.timer = unref(setTimeout(() => forget(r), KEEP_MS));
  }, REVIEW_TTL_MS));
  state().reviews.set(r.id, r);
  prune(r.ownerHash);
  return { review: publicReview(r), invitations };
}

/** Map order is creation order. Keep live invitations and evict the oldest finished results first. */
function prune(owner: string) {
  const reviews = state().reviews;
  const mine = [...reviews.values()].filter(r => r.ownerHash === owner);
  let excess = mine.length - OWNER_KEPT_REVIEWS;
  for (const r of mine) {
    if (excess <= 0) break;
    if (active(r)) continue;
    forget(r);
    excess--;
  }
  for (const r of reviews.values()) {
    if (reviews.size <= ALL_KEPT_REVIEWS) break;
    if (!active(r)) forget(r);
  }
}

export function listReviews(owner: string) {
  sweep();
  return { reviews: [...state().reviews.values()].filter(r => r.ownerHash === owner).sort((a, b) => b.created - a.created).map(publicReview) };
}

function ownReview(owner: string, reviewId: string): Review {
  sweep();
  const r = state().reviews.get(reviewId);
  if (!r || r.ownerHash !== owner) throw new ConnectError(404, "Review not found");
  return r;
}

export function revokeRecipient(owner: string, reviewId: string, recipientId: string) {
  const r = ownReview(owner, reviewId);
  const x = r.recipients.find(row => row.id === recipientId);
  if (!x) throw new ConnectError(404, "Reviewer not found");
  if (x.status === "waiting") { x.status = "revoked"; x.grant = null; }
  settle(r);
  return { review: publicReview(r) };
}

export function endReview(owner: string, reviewId: string) {
  const r = ownReview(owner, reviewId);
  close(r, "revoked");
  return { review: publicReview(r) };
}

// ---- Reviewers ---------------------------------------------------------------------------------------------------

export type ReviewAccess = { review: Review; recipient: Recipient; grant: Grant };

function bearerHash(req: Request): string | null {
  const token = req.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  return token ? hash(token) : null;
}

/** The live grant a bearer names, or null (the caller then treats the bearer as an ordinary connection token). */
export function findReviewGrant(req: Request): ReviewAccess | null {
  if (!reviewsEnabled()) return null;
  const digest = bearerHash(req);
  if (!digest) return null;
  sweep();
  for (const review of state().reviews.values()) {
    for (const recipient of review.recipients) {
      const grant = recipient.grant;
      if (grant && recipient.status === "waiting" && grant.tokenHash === digest) return { review, recipient, grant };
    }
  }
  return null;
}

/** True while the grant is the recipient's current one, the review is open and the frozen image is still held. */
function live(a: ReviewAccess): boolean {
  sweep();
  return reviewsEnabled() && state().reviews.get(a.review.id) === a.review && a.recipient.grant === a.grant &&
    a.recipient.status === "waiting" && a.review.expires > Date.now() && a.review.image !== null;
}

/** Bounded FIFO per invitation. The grant is checked again after the wait, before any tool or discovery runs. */
export async function beginReviewMcp(req: Request, a: ReviewAccess, isCall: boolean) {
  const grant = a.grant;
  if (grant.queued >= GRANT_QUEUE) throw new ConnectError(429, "Too many concurrent requests");
  if (grant.requests >= GRANT_REQUESTS || (isCall && grant.calls >= GRANT_CALLS)) throw new ConnectError(429, "Request limit reached");
  grant.requests++; if (isCall) grant.calls++;
  const prior = grant.tail ?? Promise.resolve();
  let unlock!: () => void;
  const gate = new Promise<void>(resolve => { unlock = resolve; });
  grant.tail = prior.then(() => gate);
  grant.queued++;
  let released = false;
  const release = () => { if (released) return; released = true; grant.queued--; unlock(); };
  await prior;
  if (req.signal.aborted) { release(); throw new ConnectError(409, "Request cancelled"); }
  if (!live(a)) { release(); throw new ConnectError(401, "Connection is expired or revoked"); }
  return { release, handlers: reviewHandlers(a, req.signal) };
}

function reviewHandlers(a: ReviewAccess, signal: AbortSignal): ReviewMcpHandlers {
  const check = () => {
    if (signal.aborted) throw new ReviewToolError("Request cancelled.");
    if (!live(a)) throw new ReviewToolError("This review has ended.");
  };
  return {
    read() {
      check();
      return { label: a.review.label, image: { mimeType: "image/jpeg", data: a.review.image!.data } };
    },
    submit(input: ReviewSubmission) {
      check();
      a.recipient.status = input.decision === "reply" ? "replied" : "declined";
      a.recipient.text = input.decision === "reply" ? input.text : null;
      a.recipient.grant = null;
      settle(a.review);
      return input.decision === "reply" ? "Your reply was sent privately. This review has ended for you." : "You declined. This review has ended for you.";
    },
  };
}

/** Test hooks. `simulateRestartForTests` drops all state exactly as a new process starts with none. */
export function reviewStatsForTests() {
  const { previews, reviews, rendering } = state();
  return {
    previews: previews.size,
    reviews: reviews.size,
    previewImages: [...previews.values()].filter(p => p.image).length,
    reviewImages: [...reviews.values()].filter(r => r.image).length,
    rendering: [...rendering.values()].reduce((a, b) => a + b, 0),
    queued: [...reviews.values()].flatMap(r => r.recipients).reduce((n, x) => n + (x.grant?.queued ?? 0), 0),
  };
}
export function simulateRestartForTests() {
  const s = g[KEY];
  if (s) {
    for (const p of s.previews.values()) if (p.timer) clearTimeout(p.timer);
    for (const r of s.reviews.values()) if (r.timer) clearTimeout(r.timer);
  }
  delete g[KEY];
}
