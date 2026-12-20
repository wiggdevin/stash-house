import { z } from "zod";
import { MakeStore } from "@stash/data";
import { CANVAS_ID_PATTERN, CreateMakeInputSchema, MakeResponseSchema, MakeStatusSchema, MakesResponseSchema } from "@stash/schema";
import { isSitePageView } from "@stash/doc";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, jsonRoute, parseQuery, scopedOptions, storeOf } from "@/lib/api-kit";
import { readFrame } from "@/library/server/export/frame-source";

const path = "/api/makes";
const ListQuerySchema = z.strictObject({ canvasId: z.string().regex(CANVAS_ID_PATTERN).optional(), status: MakeStatusSchema.optional() });

export const GET = apiRoute(path, "GET", (req) => {
  const q = parseQuery(req, ListQuerySchema);
  if (!q.ok) return q.res;
  const store = storeOf(req);
  if (readAuthConfig().mode === "google" && q.data.canvasId) store.assertCanvasReference(q.data.canvasId);
  return Response.json(MakesResponseSchema.parse({ makes: new MakeStore(store).list(q.data) }));
});
export const POST = jsonRoute(path, "POST", CreateMakeInputSchema, async (data, req) => {
  const store = storeOf(req), mode = readAuthConfig().mode;
  if (mode === "google") store.assertCanvasReference(data.canvasId);
  else if (mode === "open") {
    let snap: Awaited<ReturnType<typeof readFrame>>;
    try { snap = await readFrame(data.canvasId, data.frameId); }
    catch { store.assertCanvasReference(data.canvasId); return Response.json({ error: "could not read the canvas to check the frame" }, { status: 503 }); }
    if (snap && isSitePageView(snap.frame)) return Response.json({ error: "this frame is a page view; select its site owner" }, { status: 409 });
  }
  // The lookup and the insert are one store transaction (BEGIN IMMEDIATE), so 201 says this request inserted the make: a
  // make another request made for the frame first, in this process or another, is that frame's, and answers 200.
  const makes = new MakeStore(store);
  const { make, made } = store.transaction(() => {
    const existed = makes.byFrame(data.canvasId, data.frameId);
    return existed ? { make: existed, made: false } : { make: makes.ensure(data), made: true };
  });
  if (!made && make.makeType !== data.makeType) return Response.json({ error: `this frame already has a ${make.makeType} make` }, { status: 409 });
  return Response.json(MakeResponseSchema.parse({ make }), { status: made ? 201 : 200 });
});
export const OPTIONS = scopedOptions(path);
