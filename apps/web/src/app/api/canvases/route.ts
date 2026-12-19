import { CANVAS_ID_PATTERN } from "@stash/schema";
import { z } from "zod";
import { apiRoute, jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";

const path = "/api/canvases";
const id = z.string().regex(CANVAS_ID_PATTERN).optional(), title = z.string().trim().min(1).max(200);
const input = z.union([z.strictObject({ id, title }), z.strictObject({ id, name: title })]);

export const GET = apiRoute(path, "GET", (req) => Response.json({ canvases: storeOf(req).listCanvases() }));
export const POST = jsonRoute(path, "POST", input, (data, req) => {
  const canvasId = data.id ?? crypto.randomUUID();
  storeOf(req).registerCanvas(canvasId, "title" in data ? data.title : data.name);
  return Response.json({ id: canvasId }, { status: 201 });
});
export const OPTIONS = scopedOptions(path);
