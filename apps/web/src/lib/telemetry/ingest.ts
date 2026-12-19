import type { TelemetryConfig } from "./config";

export const INGEST_BODY_MAX = 5 * 1024 * 1024, INGEST_READ_MS = 10_000, INGEST_RESPONSE_MAX = 64 * 1024, INGEST_CONCURRENCY = 8;
const INGEST_TIMEOUT_MS = 10_000, RESPONSE_TYPES = new Set(["application/json", "text/plain"]);
const FORWARD = ["content-type", "content-encoding", "accept", "user-agent"] as const;
const BASE_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;
const plain = (status: number, extra?: Record<string, string>) => new Response(null, { status, headers: { ...BASE_HEADERS, ...extra } });
const inFlight = { POST: 0, GET: 0 }, LIMIT = { POST: INGEST_CONCURRENCY, GET: 2 };

export function ingestEndpoint(segments: readonly string[], key: string): { readonly method: "GET" | "POST"; readonly upstream: string } | null {
  if (!segments.length || segments.some((s) => !s || s === "." || s === ".." || /[/\\]/.test(s))) return null;
  const path = segments.join("/");
  if (path === "e" || path === "i/v0/e" || path === "s") return { method: "POST", upstream: `/${path}/` };
  return path === `array/${key}/config` ? { method: "GET", upstream: `/array/${key}/config` } : null;
}

export async function readBounded(body: ReadableStream<Uint8Array> | null, max: number, deadline: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array();
  const reader = body.getReader(), chunks: Uint8Array[] = [];
  let total = 0, timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"expired">((r) => { timer = setTimeout(() => r("expired"), Math.max(0, deadline - Date.now())); });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), expired]);
      if (next === "expired") { await reader.cancel().catch(() => undefined); return null; }
      if (next.done) break;
      if ((total += next.value.byteLength) > max) { await reader.cancel().catch(() => undefined); return null; }
      chunks.push(next.value);
    }
  } finally { clearTimeout(timer); }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

export async function forwardIngest(req: Request, segments: readonly string[], cfg: TelemetryConfig, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const endpoint = ingestEndpoint(segments, cfg.key);
  if (!endpoint) return plain(404);
  if (req.method !== endpoint.method) return plain(405, { allow: endpoint.method });
  const search = new URL(req.url).search, lane = endpoint.method;
  if (search.length > 2048) return plain(414);
  if (inFlight[lane] >= LIMIT[lane]) return plain(503, { "retry-after": "5" });
  inFlight[lane]++;
  try {
    let body: Uint8Array | undefined;
    if (lane === "POST") {
      const started = Date.now(), raw = await readBounded(req.body, INGEST_BODY_MAX, started + INGEST_READ_MS).catch(() => null);
      if (!raw) return plain(Date.now() - started >= INGEST_READ_MS ? 408 : 413);
      body = raw;
    }
    const target = new URL(endpoint.upstream, cfg.upstream); target.search = search;
    const headers = new Headers();
    for (const name of FORWARD) { const v = req.headers.get(name); if (v !== null) headers.set(name, v); }
    try {
      const res = await fetchImpl(target, { method: lane, headers, body: body as BodyInit | undefined, redirect: "manual", signal: AbortSignal.timeout(INGEST_TIMEOUT_MS) });
      if (res.status >= 300 && res.status < 400) { await res.body?.cancel().catch(() => undefined); return plain(502); }
      const payload = await readBounded(res.body, INGEST_RESPONSE_MAX, Date.now() + INGEST_TIMEOUT_MS);
      if (!payload) return plain(502);
      const type = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
      return !payload.byteLength || !RESPONSE_TYPES.has(type) ? plain(res.status) : new Response(payload as BodyInit, { status: res.status, headers: { ...BASE_HEADERS, "content-type": type } });
    } catch { return plain(502); }
  } finally { inFlight[lane]--; }
}
