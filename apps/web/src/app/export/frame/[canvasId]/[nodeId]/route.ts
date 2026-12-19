import { MOTION_DEFAULTS } from "@stash/schema";
import { CanvasPeerError } from "@/agent-server/canvas-peer";
import { requestStoreScope } from "@/lib/auth/context";
import { apiRoute, exportHtml, scopedOptions } from "@/lib/api-kit";
import { badInput, notFound, safeDecode } from "@/library/server/http";
import { frameHtml } from "@/library/server/export/frame-html";
import { frameFonts, isCanvasId, posterLookup, readFrame } from "@/library/server/export/frame-source";
import { heldSnapshot } from "@/maker/motion/server/snapshots";

const path = "/export/frame/[canvasId]/[nodeId]";
const T_PATTERN = /^\d{1,2}(\.\d{1,3})?$/;

export const GET = apiRoute(path, "GET", async (req, ctx: { params: Promise<{ canvasId: string; nodeId: string }> }) => {
  const p = await ctx.params;
  const canvasId = safeDecode(p.canvasId), nodeId = safeDecode(p.nodeId);
  if (!isCanvasId(canvasId) || nodeId.length < 1 || nodeId.length > 100) return notFound("unknown frame");
  const query = new URL(req.url).searchParams;
  const token = query.get("snap");
  let snap;
  try { snap = token !== null ? heldSnapshot(token, canvasId, nodeId) : await readFrame(canvasId, nodeId); }
  catch (e) { if (e instanceof CanvasPeerError) return Response.json({ error: `canvas unavailable: ${e.message}` }, { status: 503 }); throw e; }
  if (!snap) return notFound("unknown frame");
  const raw = query.get("t");
  const t = raw !== null ? Number(raw) : undefined;
  if (raw !== null && (!T_PATTERN.test(raw) || t! > (snap.frame.durationS ?? MOTION_DEFAULTS.durationS))) return badInput("t must be seconds from 0 to the frame's length, at most 3 decimals");
  const scope = requestStoreScope(req);
  return exportHtml(frameHtml({ ...snap, fonts: frameFonts(scope, snap.children), posterOf: posterLookup(scope), t }));
});
export const OPTIONS = scopedOptions(path);
