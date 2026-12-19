import { appPath, isLoopbackHost } from "@stash/schema";
import { useContext, useEffect, useState } from "react";
import type { FrameReview, ReviewAction, ReviewPreview, ReviewShareResult } from "@/contracts/frame-review";
import type { SetupAction, SetupReplies } from "@/contracts/workspace-setup";
import { WorkspacePathContext } from "@/lib/auth/scoped-link";

export const usePersonalReviews = () => process.env.NEXT_PUBLIC_STASH_ENABLE_BYOA === "1" && useContext(WorkspacePathContext) === null;
export const usePersonalSetup = () => usePersonalReviews() && typeof window !== "undefined" && isLoopbackHost(window.location.hostname);
export const formatTime = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
export const mcpUrl = () => window.location.origin + appPath("/api/agent/connect/mcp");

export function useExpired(expires: number) {
  const [expired, setExpired] = useState(() => expires <= Date.now());
  useEffect(() => {
    const timer = setTimeout(() => setExpired(true), Math.max(0, expires - Date.now()));
    return () => clearTimeout(timer);
  }, [expires]);
  return expired;
}

type Results = { reviewPreview: { preview: ReviewPreview }; reviewDiscard: { discarded: true }; reviewShare: ReviewShareResult; reviewList: { reviews: FrameReview[] }; reviewRevoke: { review: FrameReview }; reviewEnd: { review: FrameReview } };

export class ReviewError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export const failure = (e: unknown) => (e instanceof ReviewError ? e.message : "Could not reach Stash House. Try again.");

export async function connectPost<T>(body: unknown, fallback: string, signal?: AbortSignal, on413?: string): Promise<T> {
  const res = await fetch(appPath("/api/agent/connect"), { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  const data = await res.json();
  if (!res.ok) throw new ReviewError(res.status, res.status === 413 && on413 ? on413 : data.error || fallback);
  return data;
}

export const request = <A extends ReviewAction>(body: A, signal?: AbortSignal): Promise<Results[A["action"]]> => connectPost(body, "Review request failed.", signal);
export const discard = (preview: ReviewPreview) => { void request({ action: "reviewDiscard", previewId: preview.previewId }).catch(() => {}); };

export const smaller = "Choose a smaller selection. These picks exceed the Connect request limit.";
export const tooLarge = (body: SetupAction) => new TextEncoder().encode(JSON.stringify(body)).length > 16_384;
export const setupRequest = <A extends SetupAction>(body: A, signal?: AbortSignal): Promise<SetupReplies[A["action"]]> => connectPost(body, "Setup failed.", signal, smaller);
export const discardSetup = (requestId: string) => { void setupRequest({ action: "setupCancel", requestId }).catch(() => {}); };

export async function establishOwner(signal?: AbortSignal) {
  const res = await fetch(appPath("/api/agent/connect"), { cache: "no-store", signal });
  if (!res.ok) throw new ReviewError(res.status, "Agent connections are unavailable.");
}
