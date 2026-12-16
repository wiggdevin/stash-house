import { getIdentityStore, mintSyncGrant } from "@stash/data";
import { canvasDocName } from "@stash/doc";
import type { ChatRequest, StoreScope } from "@stash/schema";
import { pointProblem } from "@/canvas/point-mark";
import { withCanvasPeer } from "./canvas-peer";
import { agentServerConfig } from "./config";

/** Before runChat writes the user turn, check the caller's canvas with the same scope as a browser read. */
export async function checkPoint(scope: StoreScope, req: ChatRequest, sessionId: string | null): Promise<string | null> {
  const { context, mark } = req;
  if (!mark) return null;
  if (req.scope.type !== "canvas" || context.surface !== "canvas" || context.siteStart || context.siteSelection)
    return "A mark needs one selected ad or motion frame.";
  const { canvasId } = req.scope;
  const grant = mintSyncGrant(getIdentityStore(), { ...scope, canvasId, sessionId, purpose: "browser", jobId: null }, sessionId ? "google" : "open");
  const unavailable = "Could not check the marked frame. Try again or remove the mark.";
  if (!grant) return unavailable;
  return withCanvasPeer(canvasDocName(scope.workspaceId, canvasId), doc => pointProblem(doc, context.selectedNodeIds, mark), {
    token: grant.token, timeoutMs: agentServerConfig().canvasReadMs,
  }).catch(() => unavailable);
}
