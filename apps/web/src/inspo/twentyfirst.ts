import { z } from "zod";
import { readCapped } from "@/library/server/http";

export const TWENTYFIRST_ENDPOINT = "https://21st.dev/api/mcp";
const TWENTYFIRST_HOME = "https://21st.dev/", COMPONENT_QUERY_MAX = 80, COMPONENT_RESULTS_MAX = 8, TIMEOUT_MS = 8000, BODY_MAX = 512 * 1024;
const CTRL = /[\u0000-\u001f\u007f]+/g;

export interface ComponentRef { id: number; name: string; url: string; from: string | null; used: string | null; motion: boolean; }
export type ComponentSearch =
  | { mode: "results"; query: string; results: ComponentRef[] }
  /** status: the HTTP status 21st.dev answered with, when an error status caused the links-only answer (429 is a rate limit, 401 and 403 a refused key). */
  | { mode: "links"; query: string; reason: "no_key" | "refused" | "unavailable"; home: string; status?: number };
export interface SearchDeps { fetch?: typeof fetch; key?: () => string | undefined; }

export const cleanQuery = (raw: unknown): string | null =>
  typeof raw === "string" ? raw.replace(CTRL, " ").replace(/\s+/g, " ").trim().slice(0, COMPONENT_QUERY_MAX).trim() || null : null;

const text = (max: number) => z.string().transform((s) => s.replace(CTRL, " ").trim().slice(0, max)).nullable().optional().catch(null);
const ResultSchema = z.object({ type: z.string(), id: z.number().int().nonnegative(), name: z.string().min(1), url: z.string(), from: text(80), used: text(80), hasMotion: z.boolean().optional().catch(false) });

export function pageUrl(raw: string): string | null {
  try { const u = new URL(raw); return u.protocol === "https:" && u.hostname === "21st.dev" && !u.username && !u.password && !u.port && u.href.length <= 300 ? u.href : null; } catch { return null; }
}

export function parseSearchAnswer(body: unknown): ComponentRef[] | null {
  const results = (body as { result?: { structuredContent?: { results?: unknown } } } | null)?.result?.structuredContent?.results;
  if (!Array.isArray(results)) return null;
  const out: ComponentRef[] = [];
  for (const raw of results) {
    const r = ResultSchema.safeParse(raw), url = r.success && r.data.type === "component" ? pageUrl(r.data.url) : null;
    if (!r.success || !url) continue;
    out.push({ id: r.data.id, name: r.data.name.replace(CTRL, " ").trim().slice(0, 100), url, from: r.data.from ?? null, used: r.data.used ?? null, motion: r.data.hasMotion === true });
    if (out.length >= COMPONENT_RESULTS_MAX) break;
  }
  return out;
}

export const searchBody = (query: string) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search", arguments: { query, type: "component", limit: COMPONENT_RESULTS_MAX, images: 0 } } });
const INFLIGHT = Symbol.for("stash.inspo.21st.inflight");
const inflight = (): Map<string, Promise<ComponentSearch>> => ((globalThis as { [INFLIGHT]?: Map<string, Promise<ComponentSearch>> })[INFLIGHT] ??= new Map());

export function searchComponents(query: string, deps: SearchDeps = {}): Promise<ComponentSearch> {
  const key = (deps.key ?? (() => process.env.TWENTYFIRST_API_KEY))()?.trim();
  if (!key) return Promise.resolve({ mode: "links", query, reason: "no_key", home: TWENTYFIRST_HOME });
  const map = inflight(), open = map.get(query);
  if (open) return open;
  const run = send(query, key, deps.fetch ?? fetch).finally(() => map.delete(query));
  map.set(query, run);
  return run;
}

async function send(query: string, key: string, doFetch: typeof fetch): Promise<ComponentSearch> {
  const links = (reason: "refused" | "unavailable", status?: number): ComponentSearch => ({ mode: "links", query, reason, home: TWENTYFIRST_HOME, ...(status === undefined ? {} : { status }) });
  try {
    const res = await doFetch(TWENTYFIRST_ENDPOINT, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", "x-api-key": key }, body: JSON.stringify(searchBody(query)), redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status === 401 || res.status === 403 || res.status === 429) return links("refused", res.status);
    if (!res.ok) return links("unavailable", res.status);
    if (!/^application\/json\b/i.test(res.headers.get("content-type") ?? "")) return links("unavailable");
    const bytes = await readCapped(res, BODY_MAX);
    const results = bytes ? parseSearchAnswer(JSON.parse(new TextDecoder().decode(bytes))) : null;
    return results ? { mode: "results", query, results } : links("unavailable");
  } catch { return links("unavailable"); }
}
