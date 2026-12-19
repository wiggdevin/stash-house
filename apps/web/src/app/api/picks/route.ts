import { PickStore } from "@stash/data";
import { CANVAS_ID_PATTERN, PICKS_MAX } from "@stash/schema";
import { z } from "zod";
import { apiRoute, badInput, jsonRoute, notFound, parseOptionalJson, parseQuery, scopedOptions, storeOf } from "@/lib/api-kit";

const path = "/api/picks";
const CanvasIdSchema = z.string().regex(CANVAS_ID_PATTERN);
const ItemIdSchema = z.string().min(1).max(200);
const PartSchema = z.string().max(100).nullable().optional();
const RoleSchema = z.string().trim().max(40).nullable();

const ListQuerySchema = z.object({ canvasId: CanvasIdSchema.default("default") });

const AddPickBodySchema = z.strictObject({
  canvasId: CanvasIdSchema.default("default"),
  itemId: ItemIdSchema,
  part: PartSchema,
  role: RoleSchema.optional(),
});

const PatchPickBodySchema = z.union([
  z.strictObject({
    canvasId: CanvasIdSchema.default("default"),
    itemId: ItemIdSchema,
    part: PartSchema,
    role: RoleSchema,
  }),
  z.strictObject({
    canvasId: CanvasIdSchema.default("default"),
    items: z.array(z.strictObject({ itemId: ItemIdSchema, part: PartSchema })).min(1).max(PICKS_MAX),
  }),
]);

const DeletePickBodySchema = z.strictObject({
  canvasId: CanvasIdSchema.optional(),
  itemId: ItemIdSchema.optional(),
  part: PartSchema,
  clear: z.boolean().optional(),
});

const normalizeRole = (role: string | null | undefined): string | null | undefined => {
  if (role === undefined) return undefined;
  if (role === null) return null;
  const trimmed = role.trim();
  return trimmed.length > 0 ? trimmed : null;
};

export const GET = apiRoute(path, "GET", (req) => {
  const query = parseQuery(req, ListQuerySchema);
  if (!query.ok) return query.res;
  const picks = new PickStore(storeOf(req)).list(query.data.canvasId);
  return Response.json({ picks });
});

export const POST = jsonRoute(path, "POST", AddPickBodySchema, (data, req) => {
  const store = new PickStore(storeOf(req));
  const role = normalizeRole(data.role);
  store.add(data.canvasId, {
    itemId: data.itemId,
    part: data.part ?? null,
    ...(role !== undefined ? { role } : {}),
  });
  return Response.json({ picks: store.list(data.canvasId) });
});

export const PATCH = jsonRoute(path, "PATCH", PatchPickBodySchema, (data, req) => {
  const store = new PickStore(storeOf(req));
  if ("items" in data) {
    return Response.json({ picks: store.reorder(data.canvasId, data.items) });
  }
  const updated = store.setRole(data.canvasId, data.itemId, normalizeRole(data.role) ?? null, data.part ?? null);
  if (!updated) return notFound("pick not found");
  return Response.json({ picks: store.list(data.canvasId) });
});

export const DELETE = apiRoute(path, "DELETE", async (req) => {
  const body = await parseOptionalJson(req, DeletePickBodySchema, 16 * 1024);
  if (!body.ok) return body.res;
  const url = new URL(req.url).searchParams;
  const rawCanvasId = body.data.canvasId ?? url.get("canvasId") ?? "default";
  const canvasParsed = CanvasIdSchema.safeParse(rawCanvasId);
  if (!canvasParsed.success) return badInput(canvasParsed.error.issues);
  const canvasId = canvasParsed.data;
  const clear = body.data.clear ?? url.get("clear") === "1";
  const itemId = body.data.itemId ?? url.get("itemId") ?? undefined;
  const part = body.data.part !== undefined ? body.data.part : (url.get("part") ?? null);
  const store = new PickStore(storeOf(req));
  if (clear) {
    store.clear(canvasId);
  } else if (itemId) {
    store.remove(canvasId, itemId, part);
  } else {
    return badInput("give itemId or clear: true");
  }
  return Response.json({ picks: store.list(canvasId) });
});

export const OPTIONS = scopedOptions(path);
