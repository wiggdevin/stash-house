import { ComponentStore, ReceiptStore } from "@stash/data";
import { COMPONENT_CODE_MAX, COMPONENT_CSS_MAX, ComponentRuntimeSchema } from "@stash/schema";
import { z } from "zod";
import { apiRoute, jsonRoute, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, agentWrite, isAgentChangeRefused } from "../../_agent-receipt";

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
  const store = storeOf(req), components = new ComponentStore(store), agent = agentRunIdOf(req) !== null;
  try {
    const { artifact } = agentWrite(req, store, () => {
      const before = agent ? components.get(id) : null;
      return { before, artifact: components.update(id, data) };
    }, ({ before, artifact }) => (before && artifact
      // `after`: the component as this edit left it, so its undo refuses once anyone edited it since.
      ? { change: { action: "update_component", artifactId: id, before, after: artifact }, label: `Updated component "${artifact.title}"` }
      : null));
    if (!artifact) return notFound("unknown component");
    return Response.json({ artifact });
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    throw e;
  }
});

export const DELETE = apiRoute(path, "DELETE", async (req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id);
  const store = storeOf(req);
  const components = new ComponentStore(store);
  const existing = components.get(id);
  if (!existing) return notFound("unknown component");
  try {
    // People's deletes are trashed too; an agent's commits only with its change.
    const trash = agentWrite(req, store, () => store.transaction(() => {
      if (!components.delete(id)) return null;
      return new ReceiptStore(store).trashEntity("component", id, existing);
    }), (t) => (t ? { change: { action: "delete_component", trashId: t.id, artifactId: id }, label: `Deleted component "${existing.title}"` } : null));
    if (!trash) return notFound("unknown component");
    return Response.json({ deleted: true, trashId: trash.id });
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    throw e;
  }
});

export const OPTIONS = scopedOptions(path);
