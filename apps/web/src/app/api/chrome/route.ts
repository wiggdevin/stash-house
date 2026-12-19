import { ChromeStore } from "@stash/data";
import { CanvasChromeConfigSchema } from "@stash/schema";
import { z } from "zod";
import { apiRoute, jsonRoute, parseQuery, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, recordAgentChange } from "../_agent-receipt";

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
  const chrome = new ChromeStore(storeOf(req));
  const runId = agentRunIdOf(req);
  const before = runId ? chrome.get(data.scope) : undefined;
  const config = chrome.set(data.config, data.scope);
  if (runId) {
    // `after` lets undo refuse when the toolbar was edited after the run instead of overwriting that edit.
    recordAgentChange(req, { action: "update_chrome", scope: data.scope, before: before ?? null, after: chrome.get(data.scope) }, `Updated toolbar chrome (${data.scope})`);
  }
  return Response.json({ config });
});

export const DELETE = apiRoute(path, "DELETE", (req) => {
  const query = parseQuery(req, ScopeQuerySchema);
  if (!query.ok) return query.res;
  const chrome = new ChromeStore(storeOf(req));
  const runId = agentRunIdOf(req);
  const before = runId ? chrome.get(query.data.scope) : undefined;
  chrome.reset(query.data.scope);
  if (runId) {
    recordAgentChange(req, { action: "update_chrome", scope: query.data.scope, before: before ?? null, after: null }, `Reset toolbar chrome (${query.data.scope})`);
  }
  return Response.json({ reset: true });
});

export const OPTIONS = scopedOptions(path);
