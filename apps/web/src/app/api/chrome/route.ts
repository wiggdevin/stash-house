import { ChromeStore } from "@stash/data";
import { CanvasChromeConfigSchema } from "@stash/schema";
import { z } from "zod";
import { apiRoute, jsonRoute, parseQuery, scopedOptions, storeOf } from "@/lib/api-kit";

const path = "/api/chrome";
const ScopeSchema = z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9:_-]+$/);
const ScopeQuerySchema = z.object({ scope: ScopeSchema.default("default") });
const PutChromeBodySchema = z.strictObject({
  scope: ScopeSchema.default("default"),
  config: CanvasChromeConfigSchema,
});

export const GET = apiRoute(path, "GET", (req) => {
  const query = parseQuery(req, ScopeQuerySchema);
  if (!query.ok) return query.res;
  const config = new ChromeStore(storeOf(req)).get(query.data.scope);
  return Response.json({ config });
});

export const PUT = jsonRoute(path, "PUT", PutChromeBodySchema, (data, req) => {
  const config = new ChromeStore(storeOf(req)).set(data.config, data.scope);
  return Response.json({ config });
});

export const DELETE = apiRoute(path, "DELETE", (req) => {
  const query = parseQuery(req, ScopeQuerySchema);
  if (!query.ok) return query.res;
  new ChromeStore(storeOf(req)).reset(query.data.scope);
  return Response.json({ reset: true });
});

export const OPTIONS = scopedOptions(path);
