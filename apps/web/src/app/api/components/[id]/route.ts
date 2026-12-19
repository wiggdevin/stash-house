import { ComponentStore, ReceiptStore } from "@stash/data";
import { COMPONENT_CODE_MAX, COMPONENT_CSS_MAX, ComponentRuntimeSchema } from "@stash/schema";
import { z } from "zod";
import { apiRoute, jsonRoute, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, recordAgentChange } from "../../_agent-receipt";

const path = "/api/components/[id]";
type Ctx = { params: Promise<{ id: string }> };

const UpdateComponentBodySchema = z.strictObject({
  title: z.string().trim().min(1).max(200).optional(),
  runtime: ComponentRuntimeSchema.optional(),
  code: z.string().min(1).max(COMPONENT_CODE_MAX).optional(),
  css: z.string().max(COMPONENT_CSS_MAX).optional(),
  propsSchema: z.record(z.string(), z.unknown()).optional(),
  defaultProps: z.record(z.string(), z.unknown()).optional(),
  sourceItemId: z.string().min(1).max(200).nullable().optional(),
  interactionModel: z.record(z.string(), z.unknown()).nullable().optional(),
}).refine((v) => Object.values(v).some((x) => x !== undefined), { message: "give at least one field" });

export const GET = apiRoute(path, "GET", async (req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id);
  const artifact = new ComponentStore(storeOf(req)).get(id);
  return artifact ? Response.json({ artifact }) : notFound("unknown component");
});

export const PATCH = jsonRoute(path, "PATCH", UpdateComponentBodySchema, async (data, req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id);
  const components = new ComponentStore(storeOf(req));
  const before = agentRunIdOf(req) ? components.get(id) : null;
  const artifact = components.update(id, data);
  if (!artifact) return notFound("unknown component");
  if (before) {
    recordAgentChange(req, { action: "update_component", artifactId: id, before }, `Updated component "${artifact.title}"`);
  }
  return Response.json({ artifact });
});

export const DELETE = apiRoute(path, "DELETE", async (req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id);
  const store = storeOf(req);
  const components = new ComponentStore(store);
  const existing = components.get(id);
  if (!existing) return notFound("unknown component");
  const trash = store.transaction(() => {
    if (!components.delete(id)) return null;
    return new ReceiptStore(store).trashEntity("component", id, existing);
  });
  if (!trash) return notFound("unknown component");
  recordAgentChange(
    req,
    { action: "delete_component", trashId: trash.id, artifactId: id },
    `Deleted component "${existing.title}"`,
  );
  return Response.json({ deleted: true, trashId: trash.id });
});

export const OPTIONS = scopedOptions(path);
