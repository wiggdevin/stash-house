import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /export/app-flow/:canvasId/:makeId: the static flow sheet of an app-screen make (no scripts) that headless
 * Chromium screenshots or prints. Loopback callers only; strict CSP. Owner: A1. `?snap=<token>` draws the screens and
 * title an export holds (verify R1) and reads nothing live; an unknown token is a 404, never the live make.
 */
import { MakeStore, getStore } from "@stash/data";
import { MakeIdSchema } from "@stash/schema";
import { CanvasPeerError } from "@/agent-server/canvas-peer";
import { guarded, notFound, rejectForeignCaller, safeDecode } from "@/library/server/http";
import { FRAME_PAGE_CSP } from "@/library/server/export/frame-html";
import { frameFonts, isCanvasId, posterLookup, readMakeFrames } from "@/library/server/export/frame-source";
import { flowSheetHtml } from "@/maker/app/sheet";
import { heldSheetSnapshot, type SheetSnapshot } from "@/maker/motion/server/snapshots";

type Ctx = { params: Promise<{ canvasId: string; makeId: string }> };

async function handleGET(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const p = await ctx.params;
  const canvasId = safeDecode(p.canvasId);
  const makeId = safeDecode(p.makeId);
  if (!isCanvasId(canvasId) || !MakeIdSchema.safeParse(makeId).success) return notFound("unknown app screens");
  const token = new URL(req.url).searchParams.get("snap");
  let sheet: SheetSnapshot | null;
  if (token !== null) sheet = heldSheetSnapshot("app-flow", token, canvasId, makeId);
  else {
    const make = new MakeStore(getStore(requestStoreScope(req))).get(makeId);
    if (!make || make.makeType !== "app-screen" || make.canvasId !== canvasId) return notFound("unknown app screens");
    try {
      sheet = { title: make.title, frames: await readMakeFrames(canvasId, makeId) };
    } catch (e) {
      if (e instanceof CanvasPeerError) return Response.json({ error: `canvas unavailable: ${e.message}` }, { status: 503 });
      throw e;
    }
  }
  if (!sheet) return notFound("unknown app screens");
  const screens = sheet.frames;
  if (!screens.length) return notFound("the make has no screens on its canvas");
  const scale = new URL(req.url).searchParams.get("scale") === "2" ? 2 : 1;
  const html = flowSheetHtml({ title: sheet.title, screens, fonts: frameFonts(requestStoreScope(req), screens.flatMap((s) => s.children)), posterOf: posterLookup(requestStoreScope(req)), scale });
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

const scopedGET = scopedRoute("/export/app-flow/[canvasId]/[makeId]", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/export/app-flow/[canvasId]/[makeId]");
