/**
 * Caller and token checks for /api/assistant/* (Spec 3A, the `stash-library` connection; plan 2026-12-15).
 *
 * The only callers are the owner's own stdio MCP server and `stash-library-mcp setup`, on this machine. In order:
 * 1. open mode, else 404 (google mode also stops at the route boundary: fenced-5 → 403, proxy 401 without a session);
 * 2. a loopback Host (the remote open host is not accepted here, whatever the config says);
 * 3. no `Origin`, `Cookie` or `Sec-Fetch-Site` header: a browser page always sends one of them, a local client none;
 * 4. `Authorization: Bearer shm_<43>` exactly, else 401;
 * 5. a live credential of kind `assistant` (else 401), with the route's scope (else 403), renewed on use (null → 401);
 * 6. 60 calls a minute per token in memory, 2,000 calls a day per token in the database (429 with the reset time).
 * Kept apart from ext-server/guard.ts on purpose: neither token works on the other's routes (D3).
 */
import { assistantUsageToday, countAssistantCall, getStore, touchCredential, verifyCredential, type Credential, type Store } from "@stash/data";
import { openPlaceProblem } from "@stash/schema";
import { readAuthConfig } from "@/lib/auth/config";
import { requestStoreScope } from "@/lib/auth/context";
import { record } from "@/agent-server/telemetry";

export const ASSISTANT_SCOPES = ["library:read", "boards:read", "saves:create"] as const;
export type AssistantScope = (typeof ASSISTANT_SCOPES)[number];
export const ASSISTANT_READ_SCOPES: readonly AssistantScope[] = ["library:read", "boards:read"];

export const ASSISTANT_LIMITS = { perMinute: 60, callsPerDay: 2000, savesPerDay: 200 } as const;
const TOKEN = /^Bearer (shm_[A-Za-z0-9_-]{43})$/;

const json = (status: number, error: string, headers: Record<string, string> = {}) =>
  Response.json({ error }, { status, headers: { "cache-control": "no-store", ...headers } });
const notFound = () => json(404, "not found");
const forbid = (why: string) => json(403, `forbidden: ${why}`);
const unauthorized = () => json(401, "unauthorized", { "www-authenticate": "Bearer" });

/** Steps 1–3: the caller may be the owner's local client. Null to go on. Used by every assistant route but `decide`. */
export function rejectNonAssistantCaller(req: Request): Response | null {
  if (readAuthConfig().mode !== "open") return notFound();
  if (openPlaceProblem({}, { headers: req.headers }, "host")) return forbid("host is not loopback");
  if (req.headers.has("origin") || req.headers.has("cookie") || req.headers.has("sec-fetch-site")) return forbid("browser requests are not accepted");
  return null;
}

type Minute = Map<string, number[]>;
const MINUTE_KEY = Symbol.for("stash.assistant.minute");
function minute(): Minute {
  const g = globalThis as typeof globalThis & { [MINUTE_KEY]?: Minute };
  return (g[MINUTE_KEY] ??= new Map());
}
/** Test seam: forget the per-minute windows. */
export function resetAssistantRateForTests(): void {
  minute().clear();
}

const nextUtcDay = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();

export type AssistantAuth = { credential: Credential; store: Store };

/** Steps 1–6. `scope` null: any live assistant credential (me, me/revoke). */
export function authenticateAssistant(req: Request, scope: AssistantScope | null, now: Date = new Date()): AssistantAuth | { response: Response } {
  const denied = rejectNonAssistantCaller(req);
  if (denied) return { response: denied };
  const m = TOKEN.exec(req.headers.get("authorization") ?? "");
  if (!m) return { response: unauthorized() };
  const store = getStore(requestStoreScope(req));
  const found = verifyCredential(store, m[1]!, "assistant", now);
  if (!found || found.kind !== "assistant") return { response: unauthorized() };
  if (scope !== null && !found.scopes.includes(scope)) return { response: forbid(`this connection lacks ${scope}`) };
  const live = touchCredential(store, found.id, now);
  if (!live) return { response: unauthorized() };
  const t = now.getTime();
  const window = (minute().get(live.id) ?? []).filter((x) => x > t - 60_000);
  if (window.length >= ASSISTANT_LIMITS.perMinute) {
    minute().set(live.id, window);
    return { response: Response.json({ error: `limit reached: ${ASSISTANT_LIMITS.perMinute} calls a minute`, resetAt: new Date(window[0]! + 60_000).toISOString() }, { status: 429, headers: { "cache-control": "no-store" } }) };
  }
  window.push(t);
  minute().set(live.id, window);
  if (!countAssistantCall(store, live.id, ASSISTANT_LIMITS.callsPerDay, now))
    return { response: Response.json({ error: `limit reached: ${ASSISTANT_LIMITS.callsPerDay} calls a day`, resetAt: nextUtcDay(now) }, { status: 429, headers: { "cache-control": "no-store" } }) };
  return { credential: live, store };
}

/** What is left today, for `me` and limit messages. */
export function assistantAllowance(store: Store, id: string, now: Date = new Date()) {
  const used = assistantUsageToday(store, id, now);
  return {
    callsLeft: Math.max(0, ASSISTANT_LIMITS.callsPerDay - used.calls),
    savesLeft: Math.max(0, ASSISTANT_LIMITS.savesPerDay - used.saves),
    resetAt: nextUtcDay(now),
  };
}

export const assistantSaveSwitchedOn = () => process.env.STASH_ASSISTANT_SAVE_URL === "1";

/** One run per credential, UTC day and process; tool rows carry no argument text and no token. */
const BOOT = Date.now().toString(36);
const STARTED_KEY = Symbol.for("stash.assistant.telemetry");
function started(): Set<string> {
  const g = globalThis as typeof globalThis & { [STARTED_KEY]?: Set<string> };
  return (g[STARTED_KEY] ??= new Set());
}
const ERROR_CLASS: Record<number, string> = { 400: "invalid input", 403: "refused", 404: "not found", 409: "refused: in progress", 413: "refused: too large", 422: "refused", 429: "limit reached", 503: "refused: switched off" };

function logCall(credentialId: string, tool: string, ms: number, status: number, now: Date) {
  const runId = `asst_${credentialId.slice(3)}_${now.toISOString().slice(0, 10).replaceAll("-", "")}_${BOOT}`;
  record((log) => {
    if (!started().has(runId)) {
      log.start({ id: runId, scope: credentialId, door: "assistant", driver: "stash-library", model: "none" });
      started().add(runId);
    }
    log.tool(runId, tool, ms, status < 400 ? undefined : (ERROR_CLASS[status] ?? "failed"));
  });
}

/**
 * Run an assistant data route: authenticate (steps 1–6), then the handler, then one telemetry row. A refused call
 * before the token is known cannot be tied to a credential and is not logged.
 */
export async function withAssistant(req: Request, scope: AssistantScope | null, tool: string, handler: (auth: AssistantAuth) => Promise<Response> | Response): Promise<Response> {
  const t0 = performance.now();
  const auth = authenticateAssistant(req, scope);
  if ("response" in auth) return auth.response;
  let res: Response;
  try {
    res = await handler(auth);
  } catch (error) {
    logCall(auth.credential.id, tool, performance.now() - t0, 500, new Date());
    throw error;
  }
  logCall(auth.credential.id, tool, performance.now() - t0, res.status, new Date());
  res.headers.set("cache-control", "no-store");
  // The stdio server warns the model when fewer than 14 days are left (the 90-day cap).
  res.headers.set("x-stash-connection-expires", auth.credential.expiresAt);
  return res;
}
