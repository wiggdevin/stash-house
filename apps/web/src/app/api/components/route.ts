import { ComponentStore } from "@stash/data";
import { z } from "zod";
import {
  apiRoute, COMPONENT_BODY_FIELDS, COMPONENT_CODE_SCHEMA, COMPONENT_RUNTIME_SCHEMA,
  jsonRoute, parseQuery, scopedOptions, storeOf,
} from "@/lib/api-kit";
import { agentWrite, isAgentChangeRefused } from "../_agent-receipt";

const path = "/api/components";

const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

const CreateComponentBodySchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  runtime: COMPONENT_RUNTIME_SCHEMA.default("html"),
  code: COMPONENT_CODE_SCHEMA,
  ...COMPONENT_BODY_FIELDS,
});

export const GET = apiRoute(path, "GET", (req) => {
  const query = parseQuery(req, ListQuerySchema);
  if (!query.ok) return query.res;
  const artifacts = new ComponentStore(storeOf(req)).list(query.data.limit);
  return Response.json({ artifacts });
});

export const POST = jsonRoute(path, "POST", CreateComponentBodySchema, (data, req) => {
  const store = storeOf(req);
  try {
    const artifact = agentWrite(req, store, () => new ComponentStore(store).create(data), (a) => ({
      // `after`: the component as created, so its undo refuses once anyone edited it since.
      change: { action: "create_component", artifactId: a.id, after: a }, label: `Created component "${a.title}"`,
    }));
    return Response.json({ artifact }, { status: 201 });
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    throw e;
  }
});

export const OPTIONS = scopedOptions(path);
