/**
 * 21st.dev component search, server only (inspo.md slice 6; gate record docs/qa/design-companion/2e/gate.md).
 *
 * One stateless JSON-RPC POST to https://21st.dev/api/mcp calling the `search` tool, and nothing else: the tool name,
 * catalogue (`component`) and `images: 0` are fixed here, so no write, bookmark or generate tool can be reached and no
 * vendor media is sent back. Only the person's query leaves the machine (clamped, one line).
 *
 * The key is read from TWENTYFIRST_API_KEY at call time and goes only into the `x-api-key` header; it is never
 * returned, logged or put in an error. With no key the answer is links only.
 *
 * Results are marketplace metadata (terms §§2–3): untrusted text, shown as plain text with a link to the
 * https://21st.dev page; preview, video and live-preview URLs are dropped, and nothing is stored.
 */
import { z } from "zod";
import { readCapped } from "@/library/server/http";

export const TWENTYFIRST_ENDPOINT = "https://21st.dev/api/mcp";
export const TWENTYFIRST_HOME = "https://21st.dev/";
export const COMPONENT_QUERY_MAX = 80;
export const COMPONENT_RESULTS_MAX = 8;
const TIMEOUT_MS = 8000;
const BODY_MAX = 512 * 1024;

export interface ComponentRef {
  id: number;
  name: string;
  /** https://21st.dev/… only. */
  url: string;
  /** "a named library", "imported from …", "individual author", or the author's name. */
  from: string | null;
  /** "87 installs, 90 people this month". */
  used: string | null;
  motion: boolean;
}

export type ComponentSearch =
  | { mode: "results"; query: string; results: ComponentRef[] }
  | { mode: "links"; query: string; reason: "no_key" | "refused" | "unavailable"; home: string };

/** One line, plain words, at most COMPONENT_QUERY_MAX characters; null when nothing is left. */
export function cleanQuery(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const q = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, COMPONENT_QUERY_MAX).trim();
  return q || null;
}

const text = (max: number) =>
  z
    .string()
    .transform((s) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max))
    .nullable()
    .optional()
    .catch(null);

const ResultSchema = z.object({
  type: z.string(),
  id: z.number().int().nonnegative(),
  name: z.string().min(1),
  url: z.string(),
  from: text(80),
  used: text(80),
  hasMotion: z.boolean().optional().catch(false),
});

/** A page link on 21st.dev itself; anything else (another host, a CDN file, a script URL) is dropped. */
export function pageUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.hostname !== "21st.dev" || u.username || u.password || u.port) return null;
  return u.href.length <= 300 ? u.href : null;
}

/** The normalised results of a tools/call answer; unknown or malformed rows are skipped. */
export function parseSearchAnswer(body: unknown): ComponentRef[] | null {
  const results = (body as { result?: { structuredContent?: { results?: unknown } } } | null)?.result?.structuredContent?.results;
  if (!Array.isArray(results)) return null;
  const out: ComponentRef[] = [];
  for (const raw of results) {
    const r = ResultSchema.safeParse(raw);
    if (!r.success || r.data.type !== "component") continue;
    const url = pageUrl(r.data.url);
    if (!url) continue;
    out.push({ id: r.data.id, name: r.data.name.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 100), url, from: r.data.from ?? null, used: r.data.used ?? null, motion: r.data.hasMotion === true });
    if (out.length >= COMPONENT_RESULTS_MAX) break;
  }
  return out;
}

/** The exact JSON-RPC body sent for a query (tests assert it). */
export function searchBody(query: string) {
  return { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search", arguments: { query, type: "component", limit: COMPONENT_RESULTS_MAX, images: 0 } } };
}

export interface SearchDeps {
  fetch?: typeof fetch;
  /** Defaults to process.env.TWENTYFIRST_API_KEY, read on each call. */
  key?: () => string | undefined;
}

const INFLIGHT = Symbol.for("stash.inspo.21st.inflight");
const inflight = (): Map<string, Promise<ComponentSearch>> => ((globalThis as { [INFLIGHT]?: Map<string, Promise<ComponentSearch>> })[INFLIGHT] ??= new Map());

/** Search 21st.dev components. The same query in flight is sent once. Never throws. */
export function searchComponents(query: string, deps: SearchDeps = {}): Promise<ComponentSearch> {
  const key = (deps.key ?? (() => process.env.TWENTYFIRST_API_KEY))()?.trim();
  if (!key) return Promise.resolve({ mode: "links", query, reason: "no_key", home: TWENTYFIRST_HOME });
  const map = inflight();
  const open = map.get(query);
  if (open) return open;
  const run = send(query, key, deps.fetch ?? fetch).finally(() => map.delete(query));
  map.set(query, run);
  return run;
}

async function send(query: string, key: string, doFetch: typeof fetch): Promise<ComponentSearch> {
  const links = (reason: "refused" | "unavailable"): ComponentSearch => ({ mode: "links", query, reason, home: TWENTYFIRST_HOME });
  try {
    const res = await doFetch(TWENTYFIRST_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "x-api-key": key },
      body: JSON.stringify(searchBody(query)),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403 || res.status === 429) return links("refused");
    if (!res.ok || !/^application\/json\b/i.test(res.headers.get("content-type") ?? "")) return links("unavailable");
    // Streamed with a byte cap (review 2z W9): an oversized or endless answer is cut at BODY_MAX, never held whole.
    const bytes = await readCapped(res, BODY_MAX);
    if (!bytes) return links("unavailable");
    const results = parseSearchAnswer(JSON.parse(new TextDecoder().decode(bytes)));
    return results ? { mode: "results", query, results } : links("unavailable");
  } catch {
    return links("unavailable");
  }
}
