import { StoreAccessError } from "@stash/data";
import { readAuthConfig } from "@/lib/auth/config";
import { requestStoreScope } from "@/lib/auth/context";
import { RequestScopeError } from "@/lib/auth/errors";
/** Small JSON response helpers for the route handlers (owner: A). Error bodies match ApiErrorSchema. */

/** Largest JSON body a route reads (items with recipe steps are the biggest; media goes through /api/uploads). */
export const JSON_BODY_MAX = 1 << 20;

/**
 * True when the body is declared application/json. A cross-origin page can send text/plain or a form without a
 * preflight; it cannot send application/json without one, and a preflight here is never answered with CORS headers.
 */
export function isJsonRequest(req: Request): boolean {
  const type = req.headers.get("content-type");
  return type !== null && /^application\/json\s*(;|$)/i.test(type.trim());
}

/** The parsed JSON body, or null when it is not declared application/json, passes `max` bytes, or does not parse. */
export async function readJson(req: Request, max = JSON_BODY_MAX): Promise<unknown> {
  if (!isJsonRequest(req)) return null;
  const raw = await readCapped(req, max).catch(() => null);
  if (!raw) return null;
  try {
    return JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return null;
  }
}

/** Largest body of a route that takes a few options or none (3z W2). */
export const OPTIONS_BODY_MAX = 4 * 1024;

/**
 * A strict read of an optional JSON body (3z W2). No bytes at all is `{ ok: true, body: undefined }`. Bytes over `max`
 * (the rest is not read), bytes not declared application/json, or bytes that do not parse answer a 400; a bad body is
 * never turned into the default options.
 */
export async function readOptionalJson(req: Request, max = OPTIONS_BODY_MAX): Promise<{ ok: true; body: unknown } | { ok: false; res: Response }> {
  const raw = await readCapped(req, max).catch(() => null);
  if (raw === null) return { ok: false, res: badInput(`the body is over ${max} bytes`) };
  if (raw.byteLength === 0) return { ok: true, body: undefined };
  if (!isJsonRequest(req)) return { ok: false, res: badInput("the body must be application/json") };
  try {
    return { ok: true, body: JSON.parse(new TextDecoder().decode(raw)) };
  } catch {
    return { ok: false, res: badInput("the body is not JSON") };
  }
}

/** For a route that takes no options: no body or `{}` is fine (null), anything else is the 400 to answer (3z W2). */
export async function refuseBody(req: Request): Promise<Response | null> {
  const r = await readOptionalJson(req, 64);
  if (!r.ok) return r.res;
  const b = r.body;
  if (b === undefined || (b !== null && typeof b === "object" && !Array.isArray(b) && Object.keys(b).length === 0)) return null;
  return badInput("this route takes no body; send none or {}");
}

export function badInput(detail?: unknown): Response {
  return Response.json({ error: "bad input", detail }, { status: 400 });
}

export function notFound(error = "not found"): Response {
  return Response.json({ error }, { status: 404 });
}

/**
 * Route params arrive decoded from Next. Decode again only when the value still holds a valid escape (an id that
 * a client encoded twice); a literal '%' stays as it is.
 */
export function safeDecode(s: string): string {
  if (!/%[0-9A-Fa-f]{2}/.test(s)) return s;
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** Hostname of a Host header or an Origin URL, lower case, without the port. Null when it cannot be read. */
function hostnameOf(value: string, isOrigin: boolean): string | null {
  // "evil.com@127.0.0.1" would parse with 127.0.0.1 as the hostname; a Host or Origin never carries userinfo.
  if (value.includes("@")) return null;
  try {
    return new URL(isOrigin ? value : `http://${value}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** host:port of an Origin URL (default port filled in), lower case; null when it cannot be read. */
function originHost(origin: string): string | null {
  if (origin.includes("@")) return null;
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.hostname}:${u.port || (u.protocol === "https:" ? "443" : "80")}`.toLowerCase();
  } catch {
    return null;
  }
}

/** host:port of a Host header (port 80 when absent), lower case. */
function hostHeaderHost(host: string): string | null {
  if (host.includes("@")) return null;
  try {
    const u = new URL(`http://${host}`);
    return `${u.hostname}:${u.port || "80"}`.toLowerCase();
  } catch {
    return null;
  }
}

export function isLoopbackHost(hostname: string | null): boolean {
  return hostname !== null && LOOPBACK.has(hostname);
}

/**
 * Caller check for every route that changes data (local single-user app; finding 2026-12-07 #1).
 * - Host, when sent, must be a loopback name (blocks LAN clients and DNS-rebinding pages).
 * - Origin, when sent, must be this app's own origin: a loopback http(s) origin whose host and port equal the Host
 *   header (a page on another localhost port is another origin; audit 2026-12-08).
 * - Sec-Fetch-Site, when sent, must be same-origin or none ("same-site" covers every localhost port and
 *   *.localhost name, so it is refused).
 * Requests with none of these headers (curl, tests, server code) pass. Returns a 403 response, or null to go on.
 */
export function rejectForeignCaller(req: Request): Response | null {
  if (readAuthConfig().mode === "google") {
    try { requestStoreScope(req); return null; }
    catch (e) {
      if (e instanceof RequestScopeError || e instanceof StoreAccessError) return Response.json({error:e.message},{status:e.status});
      throw e;
    }
  }
  const forbid = (why: string) => Response.json({ error: `forbidden: ${why}` }, { status: 403 });
  const host = req.headers.get("host");
  if (host !== null && !isLoopbackHost(hostnameOf(host, false))) return forbid("host is not loopback");
  const origin = req.headers.get("origin");
  if (origin !== null) {
    if (!isLoopbackHost(hostnameOf(origin, true))) return forbid("cross-site request");
    const own = host !== null ? hostHeaderHost(host) : null;
    const from = originHost(origin);
    if (from === null || (own !== null && from !== own)) return forbid("cross-origin request");
  }
  const site = req.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return forbid("cross-site request");
  return null;
}

/** The whole body, or null once it passes `max` bytes (the rest is not read). */
export async function readCapped(req: { body: ReadableStream<Uint8Array> | null }, max: number): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/**
 * Wrap a route handler so an unexpected throw answers JSON 500 ({ error }) instead of Next's HTML error page, and is
 * logged once. The message is generic: internal error text never reaches the client (audit 2026-12-08).
 */
export function guarded<A extends unknown[]>(handler: (...args: A) => Promise<Response> | Response): (...args: A) => Promise<Response> {
  return async (...args: A) => {
    try {
      return await handler(...args);
    } catch (e) {
      if (e instanceof RequestScopeError || e instanceof StoreAccessError) return Response.json({error:e.message},{status:e.status});
      console.error("route failed:", e instanceof Error ? e.message : e);
      return Response.json({ error: "internal error" }, { status: 500 });
    }
  };
}

/** Search params as a plain object that keeps the FIRST value of a repeated key (CONTRACT.md "Listing"). */
export function firstParams(params: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of params) if (!(k in out)) out[k] = v;
  return out;
}


/** Store media has no workspace ownership registry until 3b. Do not accept new references to it. */
export function containsStoreMedia(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  if ("root" in value && value.root === "store") return true;
  return Object.values(value).some(containsStoreMedia);
}
