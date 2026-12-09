import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /export/storyboard/:canvasId/:makeId: the static contact sheet of a storyboard make (no scripts) that headless
 * Chromium screenshots or prints. Loopback callers only; strict CSP. Owner: S1. Every shot at rest, in shot order.
 * `?snap=<token>` draws the frames, title and spec an export holds (verify R1) and reads nothing live; an unknown
 * token is a 404, never the live storyboard.
 */
import { MakeStore, getStore } from "@stash/data";
import { MakeIdSchema } from "@stash/schema";
import { CanvasPeerError } from "@/agent-server/canvas-peer";
import { guarded, notFound, rejectForeignCaller, safeDecode } from "@/library/server/http";
import { FRAME_PAGE_CSP } from "@/library/server/export/frame-html";
import { frameFonts, isCanvasId, posterLookup, readMakeFrames } from "@/library/server/export/frame-source";
import { sheetHtml } from "@/maker/storyboard/sheet";
import { sheetSpec } from "@/maker/storyboard/server/sheet-export";
import { heldSheetSnapshot, type SheetSnapshot } from "@/maker/motion/server/snapshots";

type Ctx = { params: Promise<{ canvasId: string; makeId: string }> };

async function handleGET(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const p = await ctx.params;
  const canvasId = safeDecode(p.canvasId);
  const makeId = safeDecode(p.makeId);
  if (!isCanvasId(canvasId) || !MakeIdSchema.safeParse(makeId).success) return notFound("unknown storyboard");
  const token = new URL(req.url).searchParams.get("snap");
  let sheet: SheetSnapshot | null;
  if (token !== null) sheet = heldSheetSnapshot("storyboard", token, canvasId, makeId);
  else {
    const make = new MakeStore(getStore(requestStoreScope(req))).get(makeId);
    if (!make || make.makeType !== "storyboard" || make.canvasId !== canvasId) return notFound("unknown storyboard");
    try {
      sheet = { title: make.title, spec: sheetSpec(make), frames: await readMakeFrames(canvasId, makeId) };
    } catch (e) {
      if (e instanceof CanvasPeerError) return Response.json({ error: `canvas unavailable: ${e.message}` }, { status: 503 });
      throw e;
    }
  }
  if (!sheet) return notFound("unknown storyboard");
  const { frames } = sheet;
  if (!frames.length) return notFound("the storyboard has no shots on its canvas");
  const scale = new URL(req.url).searchParams.get("scale") === "2" ? 2 : 1;
  const html = sheetHtml({ title: sheet.title, frames, spec: sheet.spec ?? sheetSpec({ spec: null }), fonts: frameFonts(requestStoreScope(req), frames.flatMap((f) => f.children)), posterOf: posterLookup(requestStoreScope(req)), scale });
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

const scopedGET = scopedRoute("/export/storyboard/[canvasId]/[makeId]", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/export/storyboard/[canvasId]/[makeId]");
