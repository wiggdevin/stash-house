import {
  AgentModelsResponseSchema, AgentToolNameSchema, appPath, ChatEventSchema, ConversationResponseSchema, ConversationSchema,
  ConversationsResponseSchema, GenEstimateResponseSchema, GenJobResponseSchema, GenKeyStatusResponseSchema, GenOptionsResponseSchema,
  isFinalGenStatus, type AgentModelInfo, type ChatEvent, type ChatRequest, type Conversation, type GenCap, type GenEstimate,
  type GenEstimateRequest, type GenerateRequest, type GenJob, type GenKeyStatus, type GenOptions, type LoopRequest,
} from "@stash/schema";
import { z } from "zod";

export class AgentHttpError extends Error {
  constructor(readonly status: number, message: string, readonly code: string | null = null) { super(message); this.name = "AgentHttpError"; }
  get unavailable(): boolean { return this.status === 501 || this.status === 404 || this.status === 0; }
}
const JSON_HEADERS = { "content-type": "application/json" } as const;
const NO_SERVER = () => new AgentHttpError(0, "The local server did not answer.");

async function errorFrom(res: Response): Promise<AgentHttpError> {
  if (res.status === 400 && res.headers.get("content-type")?.startsWith("text/plain")) return new AgentHttpError(res.status, await res.text());
  const body: unknown = await res.json().catch(() => null), o = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const code = typeof o.code === "string" ? o.code : null;
  const fallback = res.status === 501 ? "The agent is not available yet." : res.status === 409 && code === "busy" ? "The agent is still answering here." : `Request failed (HTTP ${res.status}).`;
  return new AgentHttpError(res.status, (typeof o.error === "string" && o.error) || (typeof o.message === "string" && o.message) || fallback, code);
}
async function request<T>(url: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  let res: Response;
  try { res = await fetch(url, { ...init, headers: { ...JSON_HEADERS, ...init?.headers } }); } catch (e) { if (init?.signal?.aborted) throw e; throw NO_SERVER(); }
  if (!res.ok) throw await errorFrom(res);
  const parsed = schema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new AgentHttpError(res.status, "The server sent an answer this page does not understand.");
  return parsed.data;
}
const post = <T>(url: string, schema: z.ZodType<T>, body: unknown, signal?: AbortSignal) => request(url, schema, { method: "POST", body: JSON.stringify(body), signal });
const parseJsonLine = <T>(line: string, schema: z.ZodType<T>): T | null => {
  const s = line.trim();
  if (!s) return null;
  try { const r = schema.safeParse(JSON.parse(s)); return r.success ? r.data : null; } catch { return null; }
};
export const parseChatLine = (line: string): ChatEvent | null => parseJsonLine(line, ChatEventSchema);

async function* streamNdjson<T>(url: string, req: unknown, signal: AbortSignal, schema: z.ZodType<T>, header: string, onHeader?: (id: string) => void, chatMode = true): AsyncGenerator<T, void, undefined> {
  let res: Response;
  try { res = await fetch(url, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(req), signal }); }
  catch (e) { if (!chatMode) throw e; if (signal.aborted) return; throw e instanceof Error && e.name === "AbortError" ? e : NO_SERVER(); }
  if (chatMode && signal.aborted) return;
  if ((chatMode && !res.ok) || !res.body || !(res.headers.get("content-type") ?? "").includes("ndjson")) throw await errorFrom(res);
  const id = res.headers.get(header);
  if (res.ok && id) onHeader?.(id);
  const reader = res.body.getReader(), decoder = new TextDecoder(), onAbort = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", onAbort, { once: true });
  let buf = "";
  try {
    for (;;) {
      if (signal.aborted) return;
      const { value, done } = await reader.read();
      if (signal.aborted || done) break;
      buf += decoder.decode(value, { stream: true });
      for (let i: number; (i = buf.indexOf("\n")) >= 0; ) { const item = parseJsonLine(buf.slice(0, i), schema); buf = buf.slice(i + 1); if (item) yield item; if (signal.aborted) return; }
    }
    const tail = parseJsonLine(buf + decoder.decode(), schema);
    if (tail) yield tail;
  } finally { signal.removeEventListener("abort", onAbort); reader.releaseLock?.(); }
}

export const streamChat = (req: ChatRequest, signal: AbortSignal, onAccepted?: (id: string) => void) =>
  streamNdjson(appPath("/api/agent/chat"), req, signal, ChatEventSchema, "x-stash-conversation-id", (id) => { if (/^c_[0-9a-f]{32}$/.test(id)) onAccepted?.(id); });

const seat = { seat: z.number().int().positive(), round: z.number().int().positive() };
const loopUpdates = z.discriminatedUnion("type", [
  z.object({ type: z.literal("loop_start"), loopId: z.string() }), z.object({ type: z.literal("seat_start"), ...seat }),
  z.object({ type: z.literal("tool_call"), ...seat, name: AgentToolNameSchema }), z.object({ type: z.literal("tool_result"), ...seat, name: AgentToolNameSchema, summary: z.string() }),
  z.object({ type: z.literal("done"), ...seat }), z.object({ type: z.literal("round_done"), notesCardId: z.string().nullish() }),
  z.object({ type: z.literal("seat_done"), ...seat, ok: z.boolean(), frameIds: z.array(z.string()) }),
  z.object({ type: z.literal("error"), seat: seat.seat.optional(), round: seat.round.optional(), message: z.string() }),
  z.object({ type: z.literal("loop_done"), status: z.enum(["complete", "partial", "stopped"]), notesCardId: z.string().nullable() }),
]);
export type LoopUpdate = z.infer<typeof loopUpdates>;
export const streamLoop = (req: LoopRequest, signal: AbortSignal, accepted: (id: string) => void) =>
  streamNdjson(appPath("/api/agent/loop"), req, signal, loopUpdates, "x-stash-loop-id", accepted, false);
export async function stopLoop(id: string) { const res = await fetch(appPath(`/api/agent/loop/${encodeURIComponent(id)}/stop`), { method: "POST" }); if (!res.ok) throw await errorFrom(res); }

export const estimate = async (req: GenEstimateRequest, signal?: AbortSignal, replaces?: string) => (await post(appPath("/api/generate/estimate"), GenEstimateResponseSchema, replaces ? { ...req, replaces } : req, signal)).estimate;
export const previewEstimate = async (req: GenEstimateRequest, signal?: AbortSignal) => (await post(appPath("/api/generate/estimate"), GenEstimateResponseSchema, { ...req, preview: true }, signal)).estimate;
export const keyStatus = async (key: string, signal?: AbortSignal) => (await request(appPath(`/api/generate/${encodeURIComponent(key)}`), GenKeyStatusResponseSchema, { signal, cache: "no-store" })).key;
export const generationOptions = async (signal?: AbortSignal) => (await request(appPath("/api/generate/options"), GenOptionsResponseSchema, { signal })).options;
export const generationCap = async (signal?: AbortSignal): Promise<GenCap | null> => (await request(appPath("/api/generate/options"), GenOptionsResponseSchema, { signal, cache: "no-store" })).cap ?? null;
export const openFrameJobs = async (canvasId: string, signal?: AbortSignal): Promise<GenJob[]> => (await request(appPath(`/api/generate/options?canvas=${encodeURIComponent(canvasId)}`), GenOptionsResponseSchema, { signal, cache: "no-store" })).open ?? [];
export const generate = async (req: GenerateRequest, signal?: AbortSignal) => (await post(appPath("/api/generate"), GenJobResponseSchema, req, signal)).job;
export const getJob = async (jobId: string, signal?: AbortSignal) => (await request(appPath(`/api/generate/${encodeURIComponent(jobId)}`), GenJobResponseSchema, { signal })).job;

export async function pollJob(job: GenJob | string, opts: { signal?: AbortSignal; intervalMs?: number; maxMs?: number; onUpdate?: (j: GenJob) => void } = {}): Promise<GenJob> {
  const { signal, intervalMs = 1500, maxMs = 10 * 60_000, onUpdate } = opts, until = Date.now() + maxMs;
  let current = typeof job === "string" ? await getJob(job, signal) : job;
  onUpdate?.(current);
  while (!isFinalGenStatus(current.status)) {
    if (Date.now() > until) throw new AgentHttpError(0, "The generation is taking too long; check the canvas or library later.");
    await new Promise<void>((res, rej) => { if (signal?.aborted) return rej(new DOMException("Aborted", "AbortError")); const t = setTimeout(res, intervalMs); signal?.addEventListener("abort", () => { clearTimeout(t); rej(new DOMException("Aborted", "AbortError")); }, { once: true }); });
    current = await getJob(current.id, signal);
    onUpdate?.(current);
  }
  return current;
}

const threadUrl = (id: string, scope: string) => appPath(`/api/agent/conversations/${encodeURIComponent(id)}?scope=${encodeURIComponent(scope)}`);
export const listConversations = async (scope: string, signal?: AbortSignal): Promise<Conversation[]> => (await request(appPath(`/api/agent/conversations?scope=${encodeURIComponent(scope)}`), ConversationsResponseSchema, { signal })).conversations;
export const getConversation = (id: string, scope: string, signal?: AbortSignal) => request(threadUrl(id, scope), ConversationResponseSchema, { signal });
export const renameConversation = async (id: string, scope: string, title: string): Promise<Conversation> => (await request(threadUrl(id, scope), z.object({ conversation: ConversationSchema }), { method: "PATCH", body: JSON.stringify({ title }) })).conversation;
export async function deleteConversation(id: string, scope: string): Promise<void> {
  const res = await fetch(threadUrl(id, scope), { method: "DELETE" }).catch(() => null);
  if (!res) throw NO_SERVER();
  if (!res.ok && res.status !== 404) throw await errorFrom(res);
}
export const listModels = async (signal?: AbortSignal): Promise<AgentModelInfo[]> => (await request(appPath("/api/agent/models"), AgentModelsResponseSchema, { signal })).models;
