import { openPlaceProblem } from "@stash/schema";
export { isLoopbackHost } from "@stash/schema";
import { getLibrary, isSmartBoardError, isStoreAccessError, storeAccessMessage } from "@stash/data";
import { readAuthConfig } from "@/lib/auth/config";
import { requestStoreScope } from "@/lib/auth/context";
import { isRequestScopeError, requestScopeMessage } from "@/lib/auth/errors";

export const JSON_BODY_MAX = 1 << 20;
const OPTIONS_BODY_MAX = 4 * 1024;
const scopeErrorResponse = (e: unknown): Response | null =>
  isRequestScopeError(e) ? Response.json({ error: requestScopeMessage(e.status) }, { status: e.status })
    : isStoreAccessError(e) ? Response.json({ error: storeAccessMessage(e.status) }, { status: e.status }) : null;

export const isJsonRequest = (req: Request): boolean => /^application\/json\s*(;|$)/i.test(req.headers.get("content-type")?.trim() ?? "");

export async function readJson(req: Request, max = JSON_BODY_MAX): Promise<unknown> {
  if (!isJsonRequest(req)) return null;
  const raw = await readCapped(req, max).catch(() => null);
  if (!raw) return null;
  try { return JSON.parse(new TextDecoder().decode(raw)); } catch { return null; }
}

export async function readOptionalJson(req: Request, max = OPTIONS_BODY_MAX): Promise<{ ok: true; body: unknown } | { ok: false; res: Response }> {
  const raw = await readCapped(req, max).catch(() => null);
  if (raw === null) return { ok: false, res: badInput(`the body is over ${max} bytes`) };
  if (raw.byteLength === 0) return { ok: true, body: undefined };
  if (!isJsonRequest(req)) return { ok: false, res: badInput("the body must be application/json") };
  try { return { ok: true, body: JSON.parse(new TextDecoder().decode(raw)) }; }
  catch { return { ok: false, res: badInput("the body is not JSON") }; }
}

export async function refuseBody(req: Request): Promise<Response | null> {
  const r = await readOptionalJson(req, 64);
  if (!r.ok) return r.res;
  const b = r.body;
  return b === undefined || (b !== null && typeof b === "object" && !Array.isArray(b) && Object.keys(b).length === 0) ? null : badInput("this route takes no body; send none or {}");
}

export const badInput = (detail?: unknown): Response => Response.json({ error: "bad input", detail }, { status: 400 });
export const notFound = (error = "not found"): Response => Response.json({ error }, { status: 404 });
export const unavailableBoard = (id: string): Response =>
  getLibrary().board(id) ? Response.json({ error: `board ${id} is a read-only library board; save to a user board` }, { status: 403 }) : notFound("unknown user board");
export const safeDecode = (s: string): string => { if (!/%[0-9A-Fa-f]{2}/.test(s)) return s; try { return decodeURIComponent(s); } catch { return s; } };

export function rejectForeignCaller(req: Request): Response | null {
  const cfg = readAuthConfig();
  if (cfg.mode === "google") {
    try { requestStoreScope(req); return null; }
    catch (e) { const r = scopeErrorResponse(e); if (r) return r; throw e; }
  }
  const problem = openPlaceProblem(cfg.remote ?? {}, { headers: req.headers, method: req.method }, "http");
  return problem ? Response.json({ error: `forbidden: ${problem}` }, { status: 403 }) : null;
}

export async function readCapped(req: { body: ReadableStream<Uint8Array> | null }, max: number): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader(), chunks: Uint8Array[] = [];
  let total = 0, at = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((total += value.byteLength) > max) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

export const guarded = <A extends unknown[]>(handler: (...args: A) => Promise<Response> | Response) =>
  async (...args: A): Promise<Response> => {
    try { return await handler(...args); }
    catch (e) {
      const r = scopeErrorResponse(e);
      if (r) return r;
      // A write a smart board refuses (save into, reorder, merge), from whichever route reached the data layer.
      if (isSmartBoardError(e)) return Response.json({ error: e.message, code: e.code }, { status: e.status });
      console.error("route failed:", e instanceof Error ? e.message : e);
      return Response.json({ error: "internal error" }, { status: 500 });
    }
  };

export function firstParams(params: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of params) if (!(k in out)) out[k] = v;
  return out;
}
