import { assistantUsageToday, countAssistantCall, getStore, touchCredential, verifyCredential, type Credential, type Store } from "@stash/data";
import { openPlaceProblem } from "@stash/schema";
import { record } from "@/agent-server/telemetry";
import { scopedGuarded } from "@/lib/api-kit";
import { readAuthConfig } from "@/lib/auth/config";
import { requestStoreScope } from "@/lib/auth/context";
import { quotaUsed, takeQuota, type QuotaKind } from "./ledger";

type AssistantScope = "library:read" | "boards:read" | "saves:create" | "previews:read" | "boards:create";
export const ASSISTANT_READ_SCOPES: readonly AssistantScope[] = ["library:read", "boards:read"];
/** Granted only when the owner ticks its own box at pairing; a connection approved before these existed never has them. */
export const ASSISTANT_PREVIEW_SCOPE = "previews:read", ASSISTANT_BOARD_SCOPE = "boards:create";
/** Receipts of assistant board deletes carry this scope: the app lists them with GET /api/agent/undo?scope=assistant and undoes one with POST { receiptId }. */
export const ASSISTANT_RECEIPT_SCOPE = "assistant";
export const ASSISTANT_LIMITS = { perMinute: 60, callsPerDay: 2000, savesPerDay: 200, previewsPerDay: 600, boardsPerDay: 20, boardDeletesPerDay: 20, imageQueriesPerDay: 100 } as const;
const UPGRADE: Partial<Record<AssistantScope, string>> = {
  "previews:read": "it was not allowed to see image previews. To allow it, run `stash-library-mcp setup` again and tick \"see image previews\" when you approve",
  "boards:create": "it was not allowed to create boards. To allow it, run `stash-library-mcp setup` again and tick \"create boards\" when you approve",
};
const TOKEN = /^Bearer (shm_[A-Za-z0-9_-]{43})$/;
const noStore = (body: unknown, status: number, headers?: Record<string, string>) =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
const forbid = (why: string) => noStore({ error: `forbidden: ${why}` }, 403);
const unauthorized = () => noStore({ error: "unauthorized" }, 401, { "www-authenticate": "Bearer" });

export function rejectNonAssistantCaller(req: Request): Response | null {
  if (readAuthConfig().mode !== "open") return noStore({ error: "not found" }, 404);
  if (openPlaceProblem({}, { headers: req.headers }, "host")) return forbid("host is not loopback");
  return req.headers.has("origin") || req.headers.has("cookie") || req.headers.has("sec-fetch-site") ? forbid("browser requests are not accepted") : null;
}

const MINUTE_KEY = Symbol.for("stash.assistant.minute");
const minute = (): Map<string, number[]> => ((globalThis as typeof globalThis & { [MINUTE_KEY]?: Map<string, number[]> })[MINUTE_KEY] ??= new Map());
export const resetAssistantRateForTests = (): void => { minute().clear(); };
const nextUtcDay = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();

type AssistantAuth = { credential: Credential; store: Store };
function authenticateAssistant(req: Request, scope: AssistantScope | null, now = new Date()): AssistantAuth | { response: Response } {
  const denied = rejectNonAssistantCaller(req);
  if (denied) return { response: denied };
  const m = TOKEN.exec(req.headers.get("authorization") ?? "");
  if (!m) return { response: unauthorized() };
  const store = getStore(requestStoreScope(req));
  const found = verifyCredential(store, m[1]!, "assistant", now);
  if (!found || found.kind !== "assistant") return { response: unauthorized() };
  if (scope !== null && !found.scopes.includes(scope)) return { response: forbid(UPGRADE[scope] ? `this connection lacks ${scope}: ${UPGRADE[scope]}` : `this connection lacks ${scope}`) };
  const live = touchCredential(store, found.id, now);
  if (!live) return { response: unauthorized() };
  const t = now.getTime(), win = (minute().get(live.id) ?? []).filter((x) => x > t - 60_000);
  if (win.length >= ASSISTANT_LIMITS.perMinute) {
    minute().set(live.id, win);
    return { response: noStore({ error: `limit reached: ${ASSISTANT_LIMITS.perMinute} calls a minute`, resetAt: new Date(win[0]! + 60_000).toISOString(), window: "minute" }, 429) };
  }
  win.push(t);
  minute().set(live.id, win);
  if (!countAssistantCall(store, live.id, ASSISTANT_LIMITS.callsPerDay, now)) {
    return { response: noStore({ error: `limit reached: ${ASSISTANT_LIMITS.callsPerDay} calls a day`, resetAt: nextUtcDay(now), window: "day" }, 429) };
  }
  return { credential: live, store };
}

export function assistantAllowance(store: Store, id: string, now = new Date()) {
  const used = assistantUsageToday(store, id, now);
  return { callsLeft: Math.max(0, ASSISTANT_LIMITS.callsPerDay - used.calls), savesLeft: Math.max(0, ASSISTANT_LIMITS.savesPerDay - used.saves), resetAt: nextUtcDay(now) };
}
/** Today's room for the separately granted abilities; only the ones this connection holds are reported. */
export function assistantGrantAllowance(store: Store, credential: Credential, now = new Date()) {
  const left = (kind: QuotaKind, cap: number) => Math.max(0, cap - quotaUsed(store, credential.id, kind, now));
  return {
    imageSearchesLeft: left("imageQueries", ASSISTANT_LIMITS.imageQueriesPerDay),
    ...(credential.scopes.includes(ASSISTANT_PREVIEW_SCOPE) ? { previewsLeft: left("previews", ASSISTANT_LIMITS.previewsPerDay) } : {}),
    ...(credential.scopes.includes(ASSISTANT_BOARD_SCOPE) ? { boardsLeft: left("boards", ASSISTANT_LIMITS.boardsPerDay), boardDeletesLeft: left("boardDeletes", ASSISTANT_LIMITS.boardDeletesPerDay) } : {}),
  };
}
/** Takes from a daily quota or answers 429 with when it resets. */
export function takeAssistantQuota(store: Store, credential: Credential, kind: QuotaKind, cap: number, n = 1, now = new Date()): Response | null {
  return takeQuota(store, credential.id, kind, cap, n, now) ? null : quotaRefusal(kind, cap, now);
}
/** The 429 a used-up daily quota answers, with when it resets. */
export const quotaRefusal = (kind: QuotaKind, cap: number, now = new Date()): Response =>
  noStore({ error: `limit reached: ${cap} ${QUOTA_WORDS[kind]} a day`, resetAt: nextUtcDay(now), window: "day" }, 429);
const QUOTA_WORDS: Record<QuotaKind, string> = { previews: "previews", boards: "new boards", boardDeletes: "board deletions", imageQueries: "image searches" };
export const assistantSaveSwitchedOn = () => process.env.STASH_ASSISTANT_SAVE_URL === "1";

const BOOT = Date.now().toString(36), STARTED_KEY = Symbol.for("stash.assistant.telemetry");
const started = (): Set<string> => ((globalThis as typeof globalThis & { [STARTED_KEY]?: Set<string> })[STARTED_KEY] ??= new Set());
const ERROR_CLASS: Record<number, string> = { 400: "invalid input", 403: "refused", 404: "not found", 409: "refused: in progress", 413: "refused: too large", 422: "refused", 429: "limit reached", 503: "refused: switched off" };

function logCall(id: string, tool: string, ms: number, status: number, now: Date) {
  const runId = `asst_${id.slice(3)}_${now.toISOString().slice(0, 10).replaceAll("-", "")}_${BOOT}`;
  record((log) => {
    if (!started().has(runId)) { log.start({ id: runId, scope: id, door: "assistant", driver: "stash-library", model: "none" }); started().add(runId); }
    log.tool(runId, tool, ms, status < 400 ? undefined : (ERROR_CLASS[status] ?? "failed"));
  });
}

export async function withAssistant(req: Request, scope: AssistantScope | null, tool: string, handler: (auth: AssistantAuth) => Promise<Response> | Response): Promise<Response> {
  const t0 = performance.now(), auth = authenticateAssistant(req, scope);
  if ("response" in auth) return auth.response;
  let res: Response;
  try { res = await handler(auth); }
  catch (e) { logCall(auth.credential.id, tool, performance.now() - t0, 500, new Date()); throw e; }
  logCall(auth.credential.id, tool, performance.now() - t0, res.status, new Date());
  res.headers.set("cache-control", "no-store");
  res.headers.set("x-stash-connection-expires", auth.credential.expiresAt);
  return res;
}

export const assistantRoute = <A extends unknown[]>(
  path: string,
  method: string,
  scope: AssistantScope | null,
  tool: string | ((req: Request) => string),
  handler: (auth: AssistantAuth, req: Request, ...args: A) => Promise<Response> | Response,
) => scopedGuarded(path, method, (req, ...args: A) => withAssistant(req, scope, typeof tool === "function" ? tool(req) : tool, (auth) => handler(auth, req, ...args)));
