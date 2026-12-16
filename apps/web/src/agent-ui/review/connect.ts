import { appPath } from "@stash/schema";
import { useContext, useEffect, useState } from "react";
import type { FrameReview, ReviewAction, ReviewPreview, ReviewShareResult } from "@/contracts/frame-review";
import { WorkspacePathContext } from "@/lib/auth/scoped-link";

export function usePersonalReviews() {
  const workspace = useContext(WorkspacePathContext);
  return process.env.NEXT_PUBLIC_STASH_ENABLE_BYOA === "1" && workspace === null;
}

export function useExpired(expires: number) {
  const [expired, setExpired] = useState(() => expires <= Date.now());
  useEffect(() => {
    const timer = setTimeout(() => setExpired(true), Math.max(0, expires - Date.now()));
    return () => clearTimeout(timer);
  }, [expires]);
  return expired;
}

type Results = {
  reviewPreview: { preview: ReviewPreview };
  reviewDiscard: { discarded: true };
  reviewShare: ReviewShareResult;
  reviewList: { reviews: FrameReview[] };
  reviewRevoke: { review: FrameReview };
  reviewEnd: { review: FrameReview };
};

export class ReviewError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function failure(e: unknown) {
  return e instanceof ReviewError ? e.message : "Could not reach Stash House. Try again.";
}

export async function request<A extends ReviewAction>(body: A, signal?: AbortSignal): Promise<Results[A["action"]]> {
  const response = await fetch(appPath("/api/agent/connect"), {
    method: "POST", cache: "no-store", headers: { "content-type": "application/json" },
    body: JSON.stringify(body), signal,
  });
  const data = await response.json();
  if (!response.ok) throw new ReviewError(response.status, data.error || "Review request failed.");
  return data;
}

// Establish the owner cookie before the first POST, including on a direct canvas visit.
export async function establishOwner(signal?: AbortSignal) {
  const response = await fetch(appPath("/api/agent/connect"), { cache: "no-store", signal });
  if (!response.ok) throw new ReviewError(response.status, "Agent connections are unavailable.");
}

export function discard(preview: ReviewPreview) {
  // Unshared holds also expire on the server if the browser goes away.
  void request({ action: "reviewDiscard", previewId: preview.previewId }).catch(() => {});
}
