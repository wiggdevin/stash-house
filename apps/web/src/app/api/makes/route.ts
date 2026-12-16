import { readAuthConfig } from "@/lib/auth/config";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /api/makes?canvasId=&status=: make records, newest first. POST /api/makes {canvasId, frameId, makeType, title}:
 * the frame's make, created on first use (201) or the existing one (200). Owner: Maker-B.
 */
import { z } from "zod";
import { MakeStore, getStore } from "@stash/data";
import { CANVAS_ID_PATTERN, CreateMakeInputSchema, MakeResponseSchema, MakeStatusSchema, MakesResponseSchema } from "@stash/schema";
import { isSitePageView } from "@stash/doc";
import { badInput, firstParams, guarded, readJson, rejectForeignCaller } from "@/library/server/http";
import { readFrame } from "@/library/server/export/frame-source";

const ListQuerySchema = z.strictObject({
  canvasId: z.string().regex(CANVAS_ID_PATTERN).optional(),
  status: MakeStatusSchema.optional(),
});

async function handleGET(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const parsed = ListQuerySchema.safeParse(firstParams(new URL(req.url).searchParams));
  if (!parsed.success) return badInput(parsed.error.issues);
  const store=getStore(requestStoreScope(req));
  if (readAuthConfig().mode === "google" && parsed.data.canvasId) store.assertCanvasReference(parsed.data.canvasId);
  return Response.json(MakesResponseSchema.parse({ makes: new MakeStore(store).list(parsed.data) }));
}

async function handlePOST(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const parsed = CreateMakeInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const store = getStore(requestStoreScope(req));
  if (readAuthConfig().mode === "google") store.assertCanvasReference(parsed.data.canvasId);
  // S3a-2a B1: a page view never gets a make. Open mode reads the frame through the server canvas peer (the
  // document it trusts); a failed read refuses. Google mode has no server canvas grant for a browser request: there
  // setFrameMake and the client callers refuse a view. A frame not yet on the sync server is not known to be a view.
  if (readAuthConfig().mode === "open") {
    let snap: Awaited<ReturnType<typeof readFrame>>;
    try {
      snap = await readFrame(parsed.data.canvasId, parsed.data.frameId);
    } catch {
      // An unregistered or deleted canvas has no document to read: answer 404 for it, as google mode does.
      store.assertCanvasReference(parsed.data.canvasId);
      return Response.json({ error: "could not read the canvas to check the frame" }, { status: 503 });
    }
    if (snap && isSitePageView(snap.frame)) return Response.json({ error: "this frame is a page view; select its site owner" }, { status: 409 });
  }
  const makes = new MakeStore(store);
  const existed = makes.byFrame(parsed.data.canvasId, parsed.data.frameId);
  if (existed && existed.makeType !== parsed.data.makeType) {
    return Response.json({ error: `this frame already has a ${existed.makeType} make` }, { status: 409 });
  }
  const make = existed ?? makes.ensure(parsed.data);
  return Response.json(MakeResponseSchema.parse({ make }), { status: existed ? 200 : 201 });
}

const GET = guarded(handleGET);
const POST = guarded(handlePOST);

const scopedGET = scopedRoute("/api/makes", "GET", GET);
export { scopedGET as GET };

const scopedPOST = scopedRoute("/api/makes", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/makes");
