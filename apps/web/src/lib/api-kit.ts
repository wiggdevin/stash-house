import {
  BoardToolError,
  MakeStore,
  getIdentityStore,
  getStore,
  isStoreAccessError,
  requireCanvasPhase,
  storeAccessMessage,
  type Store,
} from "@stash/data";
import {
  CANVAS_ID_PATTERN,
  COMPONENT_CODE_MAX,
  COMPONENT_CSS_MAX,
  ComponentRuntimeSchema,
  GEN_PROMPT_MAX,
  MakeIdSchema,
  MakeOutputSchema,
  MakeSchema,
  mediaUrl,
  type Make,
  type StoreScope,
} from "@stash/schema";
import { z } from "zod";
import { CanvasPeerError } from "@/agent-server/canvas-peer";
import { agentRunOf, AgentHttpError } from "@/agent-server/errors";
import { liveRun, liveRunForContext, type LiveRun } from "@/agent-server/state";
import { readAuthConfig } from "@/lib/auth/config";
import { isRequestScopeError, requestContext, requestScopeMessage, requestStoreScope, RequestScopeError } from "@/lib/auth/context";
import { scopedOptions, scopedRoute } from "@/lib/auth/route-boundary";
import { badInput, firstParams, guarded, notFound, readJson, readOptionalJson, rejectForeignCaller, safeDecode } from "@/library/server/http";
import { FRAME_PAGE_CSP } from "@/library/server/export/frame-html";
import { makeErrorResponse, ownOrigin } from "@/library/server/export/errors";
import { isCanvasId, readMakeFrames } from "@/library/server/export/frame-source";
import { heldSheetSnapshot, type SheetSnapshot } from "@/maker/motion/server/snapshots";
import { checkSiteRunItems, siteRoute } from "@/maker/site/route-kit";

export { badInput, getStore, notFound, requestStoreScope, safeDecode, scopedOptions, scopedRoute };
export const storeOf = (req: Request) => getStore(requestStoreScope(req));

export const scopedGuarded = <A extends unknown[]>(path: string, method: string, handler: (req: Request, ...args: A) => Response | Promise<Response>) =>
  scopedRoute(path, method, guarded(handler));

export const apiRoute = <A extends unknown[]>(path: string, method: string, handler: (req: Request, ...args: A) => Response | Promise<Response>) =>
  scopedRoute(path, method, guarded((req: Request, ...args: A) => rejectForeignCaller(req) ?? handler(req, ...args)));

export async function parseJson<S extends z.ZodTypeAny>(req: Request, schema: S, max?: number): Promise<{ ok: true; data: z.infer<S> } | { ok: false; res: Response }> {
  const parsed = schema.safeParse(await readJson(req, max));
  return parsed.success ? { ok: true, data: parsed.data } : { ok: false, res: badInput(parsed.error.issues) };
}

export async function parseOptionalJson<S extends z.ZodTypeAny>(req: Request, schema: S, max?: number): Promise<{ ok: true; data: z.infer<S> } | { ok: false; res: Response }> {
  const body = await readOptionalJson(req, max);
  if (!body.ok) return body;
  const parsed = schema.safeParse(body.body === undefined ? {} : body.body);
  return parsed.success ? { ok: true, data: parsed.data } : { ok: false, res: badInput(parsed.error.issues) };
}

export function parseQuery<S extends z.ZodTypeAny>(req: Request, schema: S): { ok: true; data: z.infer<S> } | { ok: false; res: Response } {
  const parsed = schema.safeParse(firstParams(new URL(req.url).searchParams));
  return parsed.success ? { ok: true, data: parsed.data } : { ok: false, res: badInput(parsed.error.issues) };
}

export const jsonRoute = <S extends z.ZodTypeAny, A extends unknown[]>(
  path: string,
  method: string,
  schema: S,
  handler: (data: z.infer<S>, req: Request, ...args: A) => Response | Promise<Response>,
  max?: number,
) => apiRoute(path, method, async (req, ...args: A) => {
  const body = await parseJson(req, schema, max);
  return body.ok ? handler(body.data, req, ...args) : body.res;
});

export const siteAuthorizeItems = (req: Request) => ({
  authorizeItems: async (ids: readonly string[]) => { await checkSiteRunItems(req, ids); await checkSiteRunItems(req, []); },
});

export const siteJsonRoute = <S extends z.ZodTypeAny>(
  path: string,
  schema: S,
  handler: (req: Request, makeId: string, data: z.infer<S>) => Promise<Response> | Response,
  checkRun = false,
) => scopedRoute(path, "POST", siteRoute(async (req, makeId) => {
  const body = await parseJson(req, schema);
  if (!body.ok) return body.res;
  if (checkRun) await checkSiteRunItems(req, []);
  return handler(req, makeId, body.data);
}));

export function requireLiveRun(req: Request, deniedMsg: string): { run: LiveRun; runId: string; isGoogle: boolean } {
  const runId = agentRunOf(req), run = liveRun(runId), isGoogle = readAuthConfig().mode === "google";
  if (!runId || !run) throw isGoogle ? new RequestScopeError(403) : new AgentHttpError(403, deniedMsg);
  return { run, runId, isGoogle };
}

export function assertGoogleRun(req: Request, expected?: LiveRun): void {
  const actor = requestContext(req), live = actor.credentialKind === "run" ? liveRunForContext(actor) : null;
  if (!live || (expected && live !== expected)) throw new RequestScopeError(403);
}

export function boardToolErrorResponse(e: unknown): Response | null {
  if (!(e instanceof BoardToolError)) return null;
  const msg = readAuthConfig().mode === "google" && e.status === 404 ? "not found" : e.message;
  return Response.json({ error: msg }, { status: e.status });
}

export function genPromptParseError(issues: z.ZodIssue[]): Response {
  return issues.some((i) => i.path[0] === "prompt" && i.code === "too_big")
    ? Response.json(
      { error: `Prompt must be at most ${GEN_PROMPT_MAX.toLocaleString("en-US")} characters.`, detail: issues },
      { status: 400 },
    )
    : badInput(issues);
}

export const COMPONENT_BODY_FIELDS = {
  propsSchema: z.record(z.string(), z.unknown()).optional(),
  defaultProps: z.record(z.string(), z.unknown()).optional(),
  sourceItemId: z.string().min(1).max(200).nullable().optional(),
  interactionModel: z.record(z.string(), z.unknown()).nullable().optional(),
  css: z.string().max(COMPONENT_CSS_MAX).optional(),
} as const;
export const COMPONENT_CODE_SCHEMA = z.string().min(1).max(COMPONENT_CODE_MAX);
export const COMPONENT_RUNTIME_SCHEMA = ComponentRuntimeSchema;

export function normalizeColorsParam(raw: Record<string, string>): Response | null {
  if (raw.colors === undefined) return null;
  raw.colors = raw.colors.replace(/(^|,)#/g, "$1");
  return /^[a-f0-9]{6}(,[a-f0-9]{6}){0,4}$/i.test(raw.colors)
    ? null
    : badInput("colors must be 1 to 5 comma-separated six-digit hex values, e.g. F76B15");
}

export async function parseCanvasNodeParams(
  ctx: { params: Promise<{ canvasId: string; nodeId: string }> },
): Promise<{ canvasId: string; nodeId: string } | Response> {
  const p = await ctx.params;
  const canvasId = safeDecode(p.canvasId), nodeId = safeDecode(p.nodeId);
  if (!isCanvasId(canvasId) || nodeId.length < 1 || nodeId.length > 100) return notFound("unknown frame");
  return { canvasId, nodeId };
}

export async function canvasScopeOrNotFound(
  req: Request,
  ctx: { params: Promise<{ canvasId: string }> },
): Promise<{ id: string; store: Store } | Response> {
  requireCanvasPhase(getIdentityStore());
  const id = safeDecode((await ctx.params).canvasId);
  if (!CANVAS_ID_PATTERN.test(id)) return notFound("unknown canvas");
  return { id, store: storeOf(req) };
}

export const boardToolRoute = <S extends z.ZodTypeAny>(
  path: string,
  schema: S,
  run: (store: Store, id: string, data: z.infer<S>, preview: boolean) => Response,
) => jsonRoute(path, "POST", schema, async (data, req, ctx: { params: Promise<{ id: string }> }) => {
  const id = safeDecode((await ctx.params).id), preview = new URL(req.url).searchParams.get("preview") === "1";
  try { return run(storeOf(req), id, data, preview); }
  catch (e) {
    const res = boardToolErrorResponse(e);
    if (res) return res;
    throw e;
  }
});

export async function loadMake(
  req: Request,
  ctx: { params: Promise<{ makeId: string }> },
  makeType?: Make["makeType"],
  missing = "unknown make",
): Promise<{ make: Make; id: string; scope: StoreScope; store: Store } | Response> {
  const id = safeDecode((await ctx.params).makeId), scope = requestStoreScope(req), store = getStore(scope);
  const make = MakeIdSchema.safeParse(id).success ? new MakeStore(store).get(id) : null;
  return !make || (makeType && make.makeType !== makeType) ? notFound(missing) : { make, id, scope, store };
}

const SheetInputSchema = z.strictObject({ format: z.enum(["png", "pdf"]).default("png"), scale: z.union([z.literal(1), z.literal(2)]).default(1) });
const SheetOutputSchema = z.object({ make: MakeSchema, output: MakeOutputSchema, url: z.string() });

export const makeSheetExportRoute = (
  path: string,
  makeType: Make["makeType"],
  missing: string,
  run: (scope: StoreScope, make: Make, opts: z.infer<typeof SheetInputSchema>, origin: string) => Promise<{ make: Make; output: z.infer<typeof MakeOutputSchema> }>,
) => apiRoute(path, "POST", async (req, ctx: { params: Promise<{ makeId: string }> }) => {
  const loaded = await loadMake(req, ctx, makeType, missing);
  if (loaded instanceof Response) return loaded;
  const body = await parseOptionalJson(req, SheetInputSchema);
  if (!body.ok) return body.res;
  try {
    const done = await run(loaded.scope, loaded.make, body.data, ownOrigin(req));
    return Response.json(SheetOutputSchema.parse({ ...done, url: mediaUrl(done.output.media) }), { status: 201 });
  } catch (e) { return makeErrorResponse(e); }
});

export const EXPORT_HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8", "content-security-policy": FRAME_PAGE_CSP,
  "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
} as const;
export const exportHtml = (html: string) => new Response(html, { headers: EXPORT_HTML_HEADERS });

export const sheetPageRoute = (
  path: string,
  kind: "storyboard" | "app-flow",
  makeType: Make["makeType"],
  missing: string,
  emptyMsg: string,
  render: (req: Request, sheet: SheetSnapshot, scale: 1 | 2) => string,
  specOf?: (make: Make) => SheetSnapshot["spec"],
) => apiRoute(path, "GET", async (req, ctx: { params: Promise<{ canvasId: string; makeId: string }> }) => {
  const p = await ctx.params, canvasId = safeDecode(p.canvasId), makeId = safeDecode(p.makeId);
  if (!isCanvasId(canvasId) || !MakeIdSchema.safeParse(makeId).success) return notFound(missing);
  const query = new URL(req.url).searchParams, token = query.get("snap");
  let sheet: SheetSnapshot | null;
  if (token !== null) sheet = heldSheetSnapshot(kind, token, canvasId, makeId);
  else {
    const make = new MakeStore(storeOf(req)).get(makeId);
    if (!make || make.makeType !== makeType || make.canvasId !== canvasId) return notFound(missing);
    try { sheet = { title: make.title, ...(specOf ? { spec: specOf(make) } : {}), frames: await readMakeFrames(canvasId, makeId) }; }
    catch (e) { if (e instanceof CanvasPeerError) return Response.json({ error: `canvas unavailable: ${e.message}` }, { status: 503 }); throw e; }
  }
  if (!sheet) return notFound(missing);
  return sheet.frames.length ? exportHtml(render(req, sheet, query.get("scale") === "2" ? 2 : 1)) : notFound(emptyMsg);
});

export const NDJSON_HEADERS = {
  "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store",
  "x-content-type-options": "nosniff", "x-accel-buffering": "no",
} as const;
export const ndjsonLine = (e: unknown) => `${JSON.stringify(e)}\n`;
export const ndjsonRefused = (status: number, message: string, code: string) =>
  new Response(ndjsonLine({ type: "error", message, code }), { status, headers: NDJSON_HEADERS });

export function scopeOrStoreError(e: unknown): Response | null {
  if (isRequestScopeError(e)) return Response.json({ error: requestScopeMessage(e.status) }, { status: e.status });
  return isStoreAccessError(e) ? Response.json({ error: storeAccessMessage(e.status) }, { status: e.status }) : null;
}

/** How long a primed stream may stay silent before it sends a space. */
export const STREAM_QUIET_MS = 20_000;
export function ndjsonStream<T>(
  req: Request,
  events: AsyncIterator<T>,
  onStop: () => void,
  opts?: { prime?: boolean; headers?: Record<string, string>; onError?: (c: ReadableStreamDefaultController<Uint8Array>, e: unknown) => void },
): Response {
  req.signal.addEventListener("abort", onStop, { once: true });
  const enc = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(c) { if (opts?.prime) c.enqueue(enc.encode(" ")); },
    async pull(c) {
      // An agent can think for minutes without a word, and a silent connection may be closed. A space before a line of JSON changes nothing.
      const quiet = opts?.prime ? setInterval(() => { try { c.enqueue(enc.encode(" ")); } catch { /* closed */ } }, STREAM_QUIET_MS) : undefined;
      try {
        const r = await events.next();
        if (r.done) { req.signal.removeEventListener("abort", onStop); c.close(); }
        else c.enqueue(enc.encode(ndjsonLine(r.value)));
      } catch (e) {
        req.signal.removeEventListener("abort", onStop);
        if (opts?.onError) { opts.onError(c, e); c.close(); } else c.error(e);
      } finally { clearInterval(quiet); }
    },
    cancel() { onStop(); },
  }), { status: 200, headers: { ...NDJSON_HEADERS, ...opts?.headers } });
}
