/**
 * First-party PostHog ingest: /ingest/<endpoint> on the app's own origin forwards to STASH_POSTHOG_HOST, which only
 * the server can reach. The upstream origin comes only from the environment; the caller picks one of a fixed set of
 * endpoints and nothing else (no host, scheme, port or free path). Owner: telemetry (N7).
 */
import type { TelemetryConfig } from "./config";

/** Largest request body forwarded. posthog-js flushes a replay batch at ~0.9 MB of events; one oversized event (a
 * large full snapshot) is sent alone. Bodies arrive gzip-compressed with no query or header saying so (PostHog detects
 * gzip by its magic bytes), so the cap applies to the compressed bytes. The largest seen in the e2e run was 36 KB on
 * the wire (about 370 KB decoded). 5 MiB covers a large full snapshot with room. */
export const INGEST_BODY_MAX = 5 * 1024 * 1024;
/** Whole upstream exchange (connect, send, read). PostHog down means a quick 502, never a hung request. */
export const INGEST_TIMEOUT_MS = 10_000;
/** Reading the browser's body. A slow or stalled upload gets 408 (not retried by posthog-js) and frees its slot. */
export const INGEST_READ_MS = 10_000;
/** Largest upstream response passed back. PostHog answers `{"status":1}` to capture and a few KB of JSON for the
 * remote config; anything past this is not a protocol answer and becomes a 502. */
export const INGEST_RESPONSE_MAX = 64 * 1024;
/** Requests forwarded at once, per server process. Past it: 503, which posthog-js retries with backoff (at most 10
 * times per batch, retry-queue.js), so a burst or an outage cannot hold many 5 MiB buffers at once. */
export const INGEST_CONCURRENCY = 8;
/** The remote-config GET has its own small allowance outside the capture slots: posthog-js does not retry it
 * (remote-config.js), so a page that loads during a capture burst would otherwise run without its replay settings. */
export const INGEST_CONFIG_CONCURRENCY = 2;
/** Upstream media types passed back; any other body is dropped (empty answer, upstream status), so the app origin
 * never serves it. */
const RESPONSE_TYPES = new Set(["application/json", "text/plain"]);
const QUERY_MAX = 2048;

type Endpoint = { readonly method: "GET" | "POST"; readonly upstream: string };

/**
 * The endpoints posthog-js 1.457 (the `full/no-external` bundle) calls with the options in Telemetry.tsx. The browser
 * strips the trailing slash (`rewriteRequestPath`) so Next does not 308 it; the canonical upstream path is restored
 * here. No `/static/*`: the recorder is in the bundle, and the bundle has no script loader.
 */
export function ingestEndpoint(segments: readonly string[], key: string): Endpoint | null {
  // Catch-all params arrive decoded: a segment holding a separator or a dot segment is never a PostHog path.
  if (segments.length === 0 || segments.some(s => s === "" || s === "." || s === ".." || /[/\\]/.test(s))) return null;
  const path = segments.join("/");
  switch (path) {
    case "e": return { method: "POST", upstream: "/e/" }; // events
    case "i/v0/e": return { method: "POST", upstream: "/i/v0/e/" }; // events (newer capture path)
    case "s": return { method: "POST", upstream: "/s/" }; // session replay snapshots
    default:
      // Remote config, JSON. Only for this app's own project token.
      return path === `array/${key}/config` ? { method: "GET", upstream: `/array/${key}/config` } : null;
  }
}

/** Request headers passed on. Never cookie, authorization, origin, referer, host, a client address
 * (X-Forwarded-For and friends), or the app's own headers. */
const FORWARD = ["content-type", "content-encoding", "accept", "user-agent"] as const;

function forwardHeaders(req: Request): Headers {
  const out = new Headers();
  for (const name of FORWARD) {
    const value = req.headers.get(name);
    if (value !== null) out.set(name, value);
  }
  return out;
}

const BASE_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;
const plain = (status: number, extra: Record<string, string> = {}) => new Response(null, { status, headers: { ...BASE_HEADERS, ...extra } });

/** Reads a stream to the end within `max` bytes and before `deadline` (ms since epoch); null past either. */
export async function readBounded(body: ReadableStream<Uint8Array> | null, max: number, deadline: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"expired">(resolve => { timer = setTimeout(() => resolve("expired"), Math.max(0, deadline - Date.now())); });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), expired]);
      if (next === "expired") { await reader.cancel().catch(() => undefined); return null; }
      if (next.done) break;
      total += next.value.byteLength;
      if (total > max) { await reader.cancel().catch(() => undefined); return null; }
      chunks.push(next.value);
    }
  } finally {
    clearTimeout(timer);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

/** Requests in flight per allowance: capture POSTs and config GETs never take each other's slots. */
const inFlight = { POST: 0, GET: 0 };
const LIMIT = { POST: INGEST_CONCURRENCY, GET: INGEST_CONFIG_CONCURRENCY };

export async function forwardIngest(req: Request, segments: readonly string[], cfg: TelemetryConfig,
  fetchImpl: typeof fetch = fetch): Promise<Response> {
  const endpoint = ingestEndpoint(segments, cfg.key);
  if (!endpoint) return plain(404);
  if (req.method !== endpoint.method) return plain(405, { allow: endpoint.method });
  const search = new URL(req.url).search;
  if (search.length > QUERY_MAX) return plain(414);
  const lane = endpoint.method;
  if (inFlight[lane] >= LIMIT[lane]) return plain(503, { "retry-after": "5" });
  inFlight[lane]++; // taken before the body is read, released in finally
  try {
    let body: Uint8Array | undefined;
    if (endpoint.method === "POST") {
      const started = Date.now();
      const raw = await readBounded(req.body, INGEST_BODY_MAX, started + INGEST_READ_MS).catch(() => null);
      if (!raw) return plain(Date.now() - started >= INGEST_READ_MS ? 408 : 413);
      body = raw;
    }
    const target = new URL(endpoint.upstream, cfg.upstream);
    target.search = search;
    try {
      const signal = AbortSignal.timeout(INGEST_TIMEOUT_MS);
      const res = await fetchImpl(target, {
        method: endpoint.method, headers: forwardHeaders(req), body: body as BodyInit | undefined, redirect: "manual", signal,
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        return plain(502);
      }
      const payload = await readBounded(res.body, INGEST_RESPONSE_MAX, Date.now() + INGEST_TIMEOUT_MS);
      if (!payload) return plain(502);
      // The upstream status always comes back (posthog-js retries only 5xx); its body only when it is JSON or plain
      // text, else an empty answer. The body is already decoded, and upstream headers and cookies never reach the app.
      const type = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
      if (!payload.byteLength || !RESPONSE_TYPES.has(type)) return plain(res.status);
      return new Response(payload as BodyInit, { status: res.status, headers: { ...BASE_HEADERS, "content-type": type } });
    } catch {
      return plain(502);
    }
  } finally {
    inFlight[lane]--;
  }
}
