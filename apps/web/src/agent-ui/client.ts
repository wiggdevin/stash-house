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

async function errorFrom(res: Response): Promise<AgentHttpError> {
  if (res.status === 400 && res.headers.get("content-type")?.startsWith("text/plain")) return new AgentHttpError(res.status, await res.text());
  const body: unknown = await res.json().catch(() => null), o = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const code = typeof o.code === "string" ? o.code : null;
  const fallback = res.status === 501 ? "The agent is not available yet." : res.status === 409 && code === "busy" ? "The agent is still answering here." : `Request failed (HTTP ${res.status}).`;
  return new AgentHttpError(res.status, (typeof o.error === "string" && o.error) || (typeof o.message === "string" && o.message) || fallback, code);
}

async function request<T>(url: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  let res: Response;
  try { res = await fetch(url, { ...init, headers: { ...JSON_HEADERS, ...init?.headers } }); } catch (e) { if (init?.signal?.aborted) throw e; throw new AgentHttpError(0, "The local server did not answer."); }
  if (!res.ok) throw await errorFrom(res);
  const parsed = schema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new AgentHttpError(res.status, "The server sent an answer this page does not understand.");
  return parsed.data;
}
const post = <T>(url: string, schema: z.ZodType<T>, body: unknown, signal?: AbortSignal) => request(url, schema, { method: "POST", body: JSON.stringify(body), signal });

export function parseChatLine(line: string): ChatEvent | null {
  const s = line.trim();
  if (!s) return null;
  try { const r = ChatEventSchema.safeParse(JSON.parse(s)); return r.success ? r.data : null; } catch { return null; }
}

export async function* streamChat(req: ChatRequest, signal: AbortSignal, onAccepted?: (id: string) => void): AsyncGenerator<ChatEvent, void, undefined> {
  let res: Response;
  try { res = await fetch(appPath("/api/agent/chat"), { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(req), signal }); }
  catch (e) { if (signal.aborted) return; throw e instanceof Error && e.name === "AbortError" ? e : new AgentHttpError(0, "The local server did not answer."); }
  if (signal.aborted) return;
  if (!res.ok || !res.body || !(res.headers.get("content-type") ?? "").includes("ndjson")) throw await errorFrom(res);
  const id = res.headers.get("x-stash-conversation-id");
  if (id && /^c_[0-9a-f]{32}$/.test(id)) onAccepted?.(id);
  for await (const line of lines(res.body, signal)) { const event = parseChatLine(line); if (event) yield event; }
}

const seatFields = { seat: z.number().int().positive(), round: z.number().int().positive() };
const loopUpdates = z.discriminatedUnion("type", [
  z.object({ type: z.literal("loop_start"), loopId: z.string() }),
  z.object({ type: z.literal("seat_start"), ...seatFields }),
  z.object({ type: z.literal("tool_call"), ...seatFields, name: AgentToolNameSchema }),
  z.object({ type: z.literal("tool_result"), ...seatFields, name: AgentToolNameSchema, summary: z.string() }),
  z.object({ type: z.literal("done"), ...seatFields }),
  z.object({ type: z.literal("round_done"), notesCardId: z.string().nullish() }),
  z.object({ type: z.literal("seat_done"), ...seatFields, ok: z.boolean(), frameIds: z.array(z.string()) }),
  z.object({ type: z.literal("error"), seat: seatFields.seat.optional(), round: seatFields.round.optional(), message: z.string() }),
  z.object({ type: z.literal("loop_done"), status: z.enum(["complete", "partial", "stopped"]), notesCardId: z.string().nullable() }),
]);
export type LoopUpdate = z.infer<typeof loopUpdates>;

export async function* streamLoop(req: LoopRequest, signal: AbortSignal, accepted: (id: string) => void): AsyncGenerator<LoopUpdate> {
  const res = await fetch(appPath("/api/agent/loop"), { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(req), signal });
  if (!res.body || !res.headers.get("content-type")?.includes("ndjson")) throw await errorFrom(res);
  const id = res.headers.get("x-stash-loop-id");
  if (res.ok && id) accepted(id);
  for await (const line of lines(res.body, signal)) {
    if (!line.trim()) continue;
    try { const ev = loopUpdates.safeParse(JSON.parse(line)); if (ev.success) yield ev.data; } catch { /* skip */ }
  }
}
export async function stopLoop(id: string) { const res = await fetch(appPath(`/api/agent/loop/${encodeURIComponent(id)}/stop`), { method: "POST" }); if (!res.ok) throw await errorFrom(res); }

async function* lines(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader(), decoder = new TextDecoder(), onAbort = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", onAbort, { once: true });
  let buf = "";
  try {
    for (;;) {
      if (signal.aborted) return;
      const { value, done } = await reader.read();
      if (signal.aborted || done) break;
      buf += decoder.decode(value, { stream: true });
      for (let i: number; (i = buf.indexOf("\n")) >= 0; ) { const line = buf.slice(0, i); buf = buf.slice(i + 1); yield line; if (signal.aborted) return; }
    }
    buf += decoder.decode();
    if (buf) yield buf;
  } finally { signal.removeEventListener("abort", onAbort); reader.releaseLock?.(); }
}

export const estimate = async (req: GenEstimateRequest, signal?: AbortSignal, replaces?: string): Promise<GenEstimate> => (await post(appPath("/api/generate/estimate"), GenEstimateResponseSchema, replaces ? { ...req, replaces } : req, signal)).estimate;
export const previewEstimate = async (req: GenEstimateRequest, signal?: AbortSignal): Promise<GenEstimate> => (await post(appPath("/api/generate/estimate"), GenEstimateResponseSchema, { ...req, preview: true }, signal)).estimate;
export const keyStatus = async (key: string, signal?: AbortSignal): Promise<GenKeyStatus> => (await request(appPath(`/api/generate/${encodeURIComponent(key)}`), GenKeyStatusResponseSchema, { signal, cache: "no-store" })).key;
export const generationOptions = async (signal?: AbortSignal): Promise<GenOptions> => (await request(appPath("/api/generate/options"), GenOptionsResponseSchema, { signal })).options;
export const generationCap = async (signal?: AbortSignal): Promise<GenCap | null> => (await request(appPath("/api/generate/options"), GenOptionsResponseSchema, { signal, cache: "no-store" })).cap ?? null;
export const openFrameJobs = async (canvasId: string, signal?: AbortSignal): Promise<GenJob[]> => (await request(appPath(`/api/generate/options?canvas=${encodeURIComponent(canvasId)}`), GenOptionsResponseSchema, { signal, cache: "no-store" })).open ?? [];
export const generate = async (req: GenerateRequest, signal?: AbortSignal): Promise<GenJob> => (await post(appPath("/api/generate"), GenJobResponseSchema, req, signal)).job;
export const getJob = async (jobId: string, signal?: AbortSignal): Promise<GenJob> => (await request(appPath(`/api/generate/${encodeURIComponent(jobId)}`), GenJobResponseSchema, { signal })).job;

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); reject(new DOMException("Aborted", "AbortError")); }, { once: true });
});

export async function pollJob(job: GenJob | string, opts: { signal?: AbortSignal; intervalMs?: number; maxMs?: number; onUpdate?: (j: GenJob) => void } = {}): Promise<GenJob> {
  const { signal, intervalMs = 1500, maxMs = 10 * 60_000, onUpdate } = opts;
  let current = typeof job === "string" ? await getJob(job, signal) : job;
  onUpdate?.(current);
  const until = Date.now() + maxMs;
  while (!isFinalGenStatus(current.status)) {
    if (Date.now() > until) throw new AgentHttpError(0, "The generation is taking too long; check the canvas or library later.");
    await sleep(intervalMs, signal);
    current = await getJob(current.id, signal);
    onUpdate?.(current);
  }
  return current;
}

const threadUrl = (id: string, scope: string) => appPath(`/api/agent/conversations/${encodeURIComponent(id)}?scope=${encodeURIComponent(scope)}`);
export const listConversations = async (scope: string, signal?: AbortSignal): Promise<Conversation[]> => (await request(appPath(`/api/agent/conversations?scope=${encodeURIComponent(scope)}`), ConversationsResponseSchema, { signal })).conversations;
export const getConversation = (id: string, scope: string, signal?: AbortSignal) => request(threadUrl(id, scope), ConversationResponseSchema, { signal });
const RenamedSchema = z.object({ conversation: ConversationSchema });
export const renameConversation = async (id: string, scope: string, title: string): Promise<Conversation> => (await request(threadUrl(id, scope), RenamedSchema, { method: "PATCH", body: JSON.stringify({ title }) })).conversation;
export async function deleteConversation(id: string, scope: string): Promise<void> {
  const res = await fetch(threadUrl(id, scope), { method: "DELETE" }).catch(() => null);
  if (!res) throw new AgentHttpError(0, "The local server did not answer.");
  if (!res.ok && res.status !== 404) throw await errorFrom(res);
}
export const listModels = async (signal?: AbortSignal): Promise<AgentModelInfo[]> => (await request(appPath("/api/agent/models"), AgentModelsResponseSchema, { signal })).models;
