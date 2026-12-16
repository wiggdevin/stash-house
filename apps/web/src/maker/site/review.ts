import type { LiveRun } from "@/agent-server/state";

// Stored on the run itself so separate Next route bundles share the same grants and counter.
type ReviewRun = LiveRun & {
  siteReview?: { used: number; frames: Map<string, { makeId: string; rev: number }> };
};

export function siteReviews(run: ReviewRun) {
  return (run.siteReview ??= { used: 0, frames: new Map() });
}
