import { ComponentStore } from "@stash/data";
import { COMPONENT_CODE_MAX, COMPONENT_CSS_MAX, ComponentRuntimeSchema } from "@stash/schema";
import { z } from "zod";
import { apiRoute, jsonRoute, parseQuery, scopedOptions, storeOf } from "@/lib/api-kit";
import { recordAgentChange } from "../_agent-receipt";

const path = "/api/components";

const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

const CreateComponentBodySchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  runtime: ComponentRuntimeSchema.default("html"),
  code: z.string().min(1).max(COMPONENT_CODE_MAX),
  css: z.string().max(COMPONENT_CSS_MAX).optional(),
  propsSchema: z.record(z.string(), z.unknown()).optional(),
  defaultProps: z.record(z.string(), z.unknown()).optional(),
  sourceItemId: z.string().min(1).max(200).nullable().optional(),
  interactionModel: z.record(z.string(), z.unknown()).nullable().optional(),
});

export const GET = apiRoute(path, "GET", (req) => {
  const query = parseQuery(req, ListQuerySchema);
  if (!query.ok) return query.res;
  const artifacts = new ComponentStore(storeOf(req)).list(query.data.limit);
  return Response.json({ artifacts });
});

export const POST = jsonRoute(path, "POST", CreateComponentBodySchema, (data, req) => {
  const artifact = new ComponentStore(storeOf(req)).create(data);
  recordAgentChange(req, { action: "create_component", artifactId: artifact.id }, `Created component "${artifact.title}"`);
  return Response.json({ artifact }, { status: 201 });
});

export const OPTIONS = scopedOptions(path);
