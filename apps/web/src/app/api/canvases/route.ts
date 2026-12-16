import { getStore } from "@stash/data";
import { CANVAS_ID_PATTERN } from "@stash/schema";
import { z } from "zod";
import { requestStoreScope } from "@/lib/auth/context";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { badInput, guarded, readJson, rejectForeignCaller } from "@/library/server/http";

const id = z.string().regex(CANVAS_ID_PATTERN).optional();
const title = z.string().trim().min(1).max(200);
const input = z.union([z.strictObject({ id, title }), z.strictObject({ id, name: title })]);
export const GET = scopedRoute("/api/canvases","GET",guarded((req: Request) =>
  rejectForeignCaller(req) ?? Response.json({canvases:getStore(requestStoreScope(req)).listCanvases()})));
export const POST = scopedRoute("/api/canvases","POST",guarded(async (req: Request) => {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const parsed = input.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const canvasId = parsed.data.id ?? crypto.randomUUID();
  getStore(requestStoreScope(req)).registerCanvas(canvasId, "title" in parsed.data ? parsed.data.title : parsed.data.name);
  return Response.json({id:canvasId},{status:201});
}));
export const OPTIONS = scopedOptions("/api/canvases");
