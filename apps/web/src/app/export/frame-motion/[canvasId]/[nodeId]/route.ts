import { MOTION_DEFAULTS } from "@stash/schema";
import { FRAME_MOTION_LIMITS } from "@/contracts/live-canvas";
import { requestStoreScope } from "@/lib/auth/context";
import { apiRoute, exportHtml, parseCanvasNodeParams, scopedOptions } from "@/lib/api-kit";
import { badInput, notFound } from "@/library/server/http";
import { frameMotionHtml } from "@/library/server/export/frame-motion-html";
import { frameFonts, posterLookup } from "@/library/server/export/frame-source";
import { heldSnapshot } from "@/maker/motion/server/snapshots";

const path = "/export/frame-motion/[canvasId]/[nodeId]";
const T_PATTERN = /^\d{1,2}(\.\d{1,3})?$/;

export const GET = apiRoute(path, "GET", async (req, ctx: { params: Promise<{ canvasId: string; nodeId: string }> }) => {
  const ids = await parseCanvasNodeParams(ctx);
  if (ids instanceof Response) return ids;
  const { canvasId, nodeId } = ids;
  const query = new URL(req.url).searchParams;
  const snap = heldSnapshot(query.get("snap") ?? "", canvasId, nodeId);
  if (!snap) return notFound("unknown frame");
  const tokens = (query.get("t") ?? "").split(",");
  const end = snap.frame.durationS ?? MOTION_DEFAULTS.durationS;
  if (tokens.length > FRAME_MOTION_LIMITS.tiles || !tokens.every((t) => T_PATTERN.test(t) && Number(t) < end)) {
    return badInput(`t must be 1 to ${FRAME_MOTION_LIMITS.tiles} times in seconds before the frame's end, at most 3 decimals each`);
  }
  const scope = requestStoreScope(req);
  const html = frameMotionHtml({
    ...snap, fonts: frameFonts(scope, snap.children), posterOf: posterLookup(scope), times: tokens.map(Number),
  });
  return exportHtml(html);
});
export const OPTIONS = scopedOptions(path);
