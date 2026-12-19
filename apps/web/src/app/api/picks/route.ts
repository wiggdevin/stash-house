import { PickStore } from "@stash/data";
import { CANVAS_ID_PATTERN, PICKS_MAX } from "@stash/schema";
import { z } from "zod";
import { apiRoute, badInput, jsonRoute, notFound, parseOptionalJson, parseQuery, scopedOptions, storeOf } from "@/lib/api-kit";
import { itemExists } from "@/library/server/catalog";
import { agentRunIdOf, agentWrite, isAgentChangeRefused } from "../_agent-receipt";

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

const normalizeRole = (role: string | null | undefined): "background" | "component" | null | undefined => {
  if (role === undefined) return undefined;
  if (role === null) return null;
  const trimmed = role.trim().toLowerCase();
  if (!trimmed) return null;
  return trimmed === "background" ? "background" : "component";
};

export const GET = apiRoute(path, "GET", (req) => {
  const query = parseQuery(req, ListQuerySchema);
  if (!query.ok) return query.res;
  const picks = new PickStore(storeOf(req)).list(query.data.canvasId);
  return Response.json({ picks });
});

export const POST = jsonRoute(path, "POST", AddPickBodySchema, (data, req) => {
  const store = storeOf(req);
  if (!itemExists(data.itemId, store)) return notFound("unknown item");
  const picks = new PickStore(store), agent = agentRunIdOf(req) !== null;
  const role = normalizeRole(data.role);
  try {
    agentWrite(req, store, () => {
      const before = agent ? picks.list(data.canvasId) : null;
      picks.add(data.canvasId, { itemId: data.itemId, part: data.part ?? null, ...(role !== undefined ? { role } : {}) });
      return before;
    }, (before) => (before ? { change: { action: "update_picks", canvasId: data.canvasId, before }, label: "Added canvas pick" } : null));
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    throw e;
  }
  return Response.json({ picks: picks.list(data.canvasId) });
});

export const PATCH = jsonRoute(path, "PATCH", PatchPickBodySchema, (data, req) => {
  const store = storeOf(req), picks = new PickStore(store), agent = agentRunIdOf(req) !== null;
  try {
    if ("items" in data) {
      const { next } = agentWrite(req, store, () => {
        const before = agent ? picks.list(data.canvasId) : null;
        return { before, next: picks.reorder(data.canvasId, data.items) };
      }, ({ before }) => (before ? { change: { action: "update_picks", canvasId: data.canvasId, before }, label: "Reordered canvas picks" } : null));
      return Response.json({ picks: next });
    }
    const { updated } = agentWrite(req, store, () => {
      const before = agent ? picks.list(data.canvasId) : null;
      return { before, updated: picks.setRole(data.canvasId, data.itemId, normalizeRole(data.role) ?? null, data.part ?? null) };
    }, ({ before, updated }) => (before && updated ? { change: { action: "update_picks", canvasId: data.canvasId, before }, label: "Updated canvas pick role" } : null));
    if (!updated) return notFound("pick not found");
    return Response.json({ picks: picks.list(data.canvasId) });
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    throw e;
  }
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
  if (!clear && !itemId) return badInput("give itemId or clear: true");
  const store = storeOf(req), picks = new PickStore(store), agent = agentRunIdOf(req) !== null;
  try {
    agentWrite(req, store, () => {
      const before = agent ? picks.list(canvasId) : null;
      if (clear) picks.clear(canvasId);
      else picks.remove(canvasId, itemId!, part);
      return before;
    }, (before) => (before ? { change: { action: "update_picks", canvasId, before }, label: clear ? "Cleared canvas picks" : "Removed canvas pick" } : null));
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    throw e;
  }
  return Response.json({ picks: picks.list(canvasId) });
});

export const OPTIONS = scopedOptions(path);
