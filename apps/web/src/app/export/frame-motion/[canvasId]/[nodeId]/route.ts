import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /export/frame-motion/:canvasId/:nodeId?snap=<token>&t=<t1,t2,...>: the static HTML of one motion frame drawn at
 * several times, that headless Chromium screenshots for view_live_frame_motion. Same guard, CSP and headers as the
 * frame page. It draws only a held snapshot: no token, or one for another frame, canvas or kind, is a 404, and there is
 * no live read. `t` is 1 to 9 times in seconds (at most 3 decimals), each before the frame's end, else 400.
 */
import { MOTION_DEFAULTS } from "@stash/schema";
import { FRAME_MOTION_LIMITS } from "@/contracts/live-canvas";
import { badInput, guarded, notFound, rejectForeignCaller, safeDecode } from "@/library/server/http";
import { FRAME_PAGE_CSP } from "@/library/server/export/frame-html";
import { frameMotionHtml } from "@/library/server/export/frame-motion-html";
import { frameFonts, isCanvasId, posterLookup } from "@/library/server/export/frame-source";
import { heldSnapshot } from "@/maker/motion/server/snapshots";

type Ctx = { params: Promise<{ canvasId: string; nodeId: string }> };

const T_PATTERN = /^\d{1,2}(\.\d{1,3})?$/;

async function handleGET(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const p = await ctx.params;
  const canvasId = safeDecode(p.canvasId);
  const nodeId = safeDecode(p.nodeId);
  if (!isCanvasId(canvasId) || nodeId.length < 1 || nodeId.length > 100) return notFound("unknown frame");
  const query = new URL(req.url).searchParams;
  const snap = heldSnapshot(query.get("snap") ?? "", canvasId, nodeId);
  if (!snap) return notFound("unknown frame");
  const tokens = (query.get("t") ?? "").split(",");
  const end = snap.frame.durationS ?? MOTION_DEFAULTS.durationS;
  if (tokens.length > FRAME_MOTION_LIMITS.tiles || !tokens.every((t) => T_PATTERN.test(t) && Number(t) < end)) {
    return badInput(`t must be 1 to ${FRAME_MOTION_LIMITS.tiles} times in seconds before the frame's end, at most 3 decimals each`);
  }
  const scope = requestStoreScope(req);
  const html = frameMotionHtml({ ...snap, fonts: frameFonts(scope, snap.children), posterOf: posterLookup(scope), times: tokens.map(Number) });
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": FRAME_PAGE_CSP,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

const GET = guarded(handleGET);

const scopedGET = scopedRoute("/export/frame-motion/[canvasId]/[nodeId]", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/export/frame-motion/[canvasId]/[nodeId]");
