import { appPath, isLoopbackHost } from "@stash/schema";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FrameReview, ReviewAction, ReviewPreview, ReviewShareResult } from "@/contracts/frame-review";
import type { SetupAction, SetupReplies } from "@/contracts/workspace-setup";
import { WorkspacePathContext } from "@/lib/auth/scoped-link";

export const usePersonalReviews = () => process.env.NEXT_PUBLIC_STASH_ENABLE_BYOA === "1" && useContext(WorkspacePathContext) === null;
export const usePersonalSetup = () => usePersonalReviews() && typeof window !== "undefined" && isLoopbackHost(window.location.hostname);
export const formatTime = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
export const mcpUrl = () => window.location.origin + appPath("/api/agent/connect/mcp");
export function useExpired(expires: number) {
  const [expired, setExpired] = useState(() => expires <= Date.now());
  useEffect(() => { const t = setTimeout(() => setExpired(true), Math.max(0, expires - Date.now())); return () => clearTimeout(t); }, [expires]);
  return expired;
}

type Results = { reviewPreview: { preview: ReviewPreview }; reviewDiscard: { discarded: true }; reviewShare: ReviewShareResult; reviewList: { reviews: FrameReview[] }; reviewRevoke: { review: FrameReview }; reviewEnd: { review: FrameReview } };
export class ReviewError extends Error { constructor(readonly status: number, message: string) { super(message); } }
export const failure = (e: unknown) => (e instanceof ReviewError ? e.message : "Could not reach Stash House. Try again.");
export async function connectPost<T>(body: unknown, fallback: string, signal?: AbortSignal, on413?: string): Promise<T> {
  const res = await fetch(appPath("/api/agent/connect"), body === undefined ? { cache: "no-store", signal } : { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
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
export function useConnectPoll(active: boolean, load: (signal: AbortSignal) => Promise<"poll" | "focus" | "stop">, deps: readonly unknown[]) {
  const fn = useRef(load); fn.current = load;
  useLayoutEffect(() => {
    if (!active) return;
    const ctrl = new AbortController(); let timer: ReturnType<typeof setTimeout>;
    const run = async () => { const next = await fn.current(ctrl.signal); if (ctrl.signal.aborted) return; if (next === "focus") window.addEventListener("focus", run, { once: true }); else if (next === "poll") timer = setTimeout(run, 2000); };
    void run();
    return () => { ctrl.abort(); clearTimeout(timer); window.removeEventListener("focus", run); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, ...deps]);
}
