import { appPath, isLoopbackHost } from "@stash/schema";
import type { SetupAction, SetupReplies } from "@/contracts/workspace-setup";
import { ReviewError, usePersonalReviews } from "../review/connect";

export function usePersonalSetup() {
  return usePersonalReviews() && typeof window !== "undefined" && isLoopbackHost(window.location.hostname);
}

// Connect reads at most 16 KiB, including names, JSON escaping and source save IDs.
export const tooLarge = (body: SetupAction) => new TextEncoder().encode(JSON.stringify(body)).length > 16_384;
export const smaller = "Choose a smaller selection. These picks exceed the Connect request limit.";

export async function request<A extends SetupAction>(body: A, signal?: AbortSignal): Promise<SetupReplies[A["action"]]> {
  const response = await fetch(appPath("/api/agent/connect"), {
    method: "POST", cache: "no-store", headers: { "content-type": "application/json" },
    body: JSON.stringify(body), signal,
  });
  const data = await response.json();
  if (!response.ok) throw new ReviewError(response.status, response.status === 413 ? smaller : data.error || "Setup failed.");
  return data;
}

export function discard(requestId: string) {
  // No invitation has been delivered. The server also expires abandoned previews.
  void request({ action: "setupCancel", requestId }).catch(() => {});
}
