import { getStore } from "@stash/data";
import { CANVAS_ID_PATTERN } from "@stash/schema";
import { z } from "zod";
import { requestStoreScope } from "@/lib/auth/context";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { badInput, guarded, readJson } from "@/library/server/http";

const input = z.strictObject({id: z.string().regex(CANVAS_ID_PATTERN), title: z.string().trim().min(1).max(200)});
export const GET = scopedRoute("/api/canvases","GET",guarded((req: Request) =>
  Response.json({canvases:getStore(requestStoreScope(req)).listCanvases()})));
export const POST = scopedRoute("/api/canvases","POST",guarded(async (req: Request) => {
  const parsed = input.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  getStore(requestStoreScope(req)).registerCanvas(parsed.data.id,parsed.data.title);
  return Response.json({id:parsed.data.id},{status:201});
}));
export const OPTIONS = scopedOptions("/api/canvases");
