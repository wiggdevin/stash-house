import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /export/frame/:canvasId/:nodeId: the static HTML of one frame (no scripts) that headless Chromium screenshots
 * for export. Loopback callers only; strict CSP (same-origin images, media and fonts). Owner: Maker-B.
 * `?t=<seconds>` (0..the frame's durationS, at most 3 decimals, else 400) poses nodes that carry `anim` at that time:
 * a motion poster or one render frame. Still no scripts. `?snap=<token>` draws the frame copy a running motion render
 * holds (3z B2) instead of the live canvas; an unknown token is a 404, never the live frame.
 */
import { CanvasPeerError } from "@/agent-server/canvas-peer";
import { MOTION_DEFAULTS } from "@stash/schema";
import { badInput, guarded, notFound, rejectForeignCaller, safeDecode } from "@/library/server/http";
import { FRAME_PAGE_CSP, frameHtml } from "@/library/server/export/frame-html";
import { frameFonts, isCanvasId, posterLookup, readFrame } from "@/library/server/export/frame-source";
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
  const token = new URL(req.url).searchParams.get("snap");
  let snap;
  try {
    snap = token !== null ? heldSnapshot(token, canvasId, nodeId) : await readFrame(canvasId, nodeId);
  } catch (e) {
    if (e instanceof CanvasPeerError) return Response.json({ error: `canvas unavailable: ${e.message}` }, { status: 503 });
    throw e;
  }
  if (!snap) return notFound("unknown frame");
  const raw = new URL(req.url).searchParams.get("t");
  let t: number | undefined;
  if (raw !== null) {
    t = Number(raw);
    if (!T_PATTERN.test(raw) || t > (snap.frame.durationS ?? MOTION_DEFAULTS.durationS)) return badInput("t must be seconds from 0 to the frame's length, at most 3 decimals");
  }
  const html = frameHtml({ ...snap, fonts: frameFonts(requestStoreScope(req), snap.children), posterOf: posterLookup(requestStoreScope(req)), t });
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

const scopedGET = scopedRoute("/export/frame/[canvasId]/[nodeId]", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/export/frame/[canvasId]/[nodeId]");
