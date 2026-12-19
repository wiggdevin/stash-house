import { ChromeStore } from "@stash/data";
import { CanvasChromeConfigSchema } from "@stash/schema";
import { z } from "zod";
import { apiRoute, jsonRoute, parseQuery, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, commitAgentChange, isAgentChangeRefused } from "../_agent-receipt";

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
  const store = storeOf(req), chrome = new ChromeStore(store);
  if (!agentRunIdOf(req)) return Response.json({ config: chrome.set(data.config, data.scope) });
  try {
    // `after` lets undo refuse when the toolbar was edited after the run instead of overwriting that edit. The change
    // is recorded in the same transaction, so the toolbar never changes without it.
    const { config } = commitAgentChange(req, store, () => {
      const before = chrome.get(data.scope), config = chrome.set(data.config, data.scope);
      return { config, before, after: chrome.get(data.scope) };
    }, ({ before, after }) => ({ change: { action: "update_chrome", scope: data.scope, before: before ?? null, after }, label: `Updated toolbar chrome (${data.scope})` }));
    return Response.json({ config });
  } catch (e) { if (isAgentChangeRefused(e)) return e.response(); throw e; }
});

export const DELETE = apiRoute(path, "DELETE", (req) => {
  const query = parseQuery(req, ScopeQuerySchema);
  if (!query.ok) return query.res;
  const store = storeOf(req), chrome = new ChromeStore(store), scope = query.data.scope;
  if (!agentRunIdOf(req)) { chrome.reset(scope); return Response.json({ reset: true }); }
  try {
    commitAgentChange(req, store, () => { const before = chrome.get(scope); chrome.reset(scope); return before; },
      (before) => ({ change: { action: "update_chrome", scope, before: before ?? null, after: null }, label: `Reset toolbar chrome (${scope})` }));
    return Response.json({ reset: true });
  } catch (e) { if (isAgentChangeRefused(e)) return e.response(); throw e; }
});

export const OPTIONS = scopedOptions(path);
