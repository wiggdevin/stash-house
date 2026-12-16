import { appPath } from "@stash/schema";
/**
 * Browser client for the agent layer (owner: Agent-B). Port of the streaming part of
 * morphic-studio-clone web/src/lib/editor/copilot.svelte.ts (streamCopilot) to the contract in docs/CONTRACT.md
 * "Agent layer".
 * - streamChat: POST /api/agent/chat, read the NDJSON body line by line, parse each line with ChatEventSchema and drop
 *   lines that fail (not JSON, or not a known event). The iterator ends as soon as the signal aborts, even when the
 *   body never closes.
 * - estimate / generate / getJob / pollJob wrap /api/generate*. listConversations / getConversation /
 *   deleteConversation wrap /api/agent/conversations*. listModels wraps GET /api/agent/models.
 * Every error the UI shows comes from AgentHttpError (status + the server's `error` text and `code`), never a stack.
 */
import {
  AgentModelsResponseSchema,
  ChatEventSchema,
  ConversationResponseSchema,
  ConversationSchema,
  ConversationsResponseSchema,
  GenEstimateResponseSchema,
  GenOptionsResponseSchema,
  GenJobResponseSchema,
  GenKeyStatusResponseSchema,
  isFinalGenStatus,
  type AgentModelInfo,
  type ChatEvent,
  type ChatRequest,
  type LoopRequest,
  AgentToolNameSchema,
  type Conversation,
  type GenEstimate,
  type GenEstimateRequest,
  type GenKeyStatus,
  type GenJob,
  type GenCap,
  type GenOptions,
  type GenerateRequest,
} from "@stash/schema";
import { z } from "zod";

export class AgentHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = "AgentHttpError";
  }
  /** The route exists but is not built yet (scaffold 501) or is missing (404). */
  get unavailable(): boolean {
    return this.status === 501 || this.status === 404 || this.status === 0;
  }
}

const JSON_HEADERS = { "content-type": "application/json" } as const;

async function errorFrom(res: Response): Promise<AgentHttpError> {
  const plain = res.status === 400 && res.headers.get("content-type")?.startsWith("text/plain");
  if (plain) return new AgentHttpError(res.status, await res.text());
  const body: unknown = await res.json().catch(() => null);
  const o = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const code = typeof o.code === "string" ? o.code : null;
  const fallback =
    res.status === 501 ? "The agent is not available yet." : res.status === 409 && code === "busy" ? "The agent is still answering here." : `Request failed (HTTP ${res.status}).`;
  // JSON routes send {error}; the chat route refuses with one NDJSON line {type:"error", message, code}.
  const text = typeof o.error === "string" && o.error ? o.error : typeof o.message === "string" && o.message ? o.message : fallback;
  return new AgentHttpError(res.status, text, code);
}

async function request<T>(url: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, headers: { ...JSON_HEADERS, ...init?.headers } });
  } catch (e) {
    if (init?.signal?.aborted) throw e;
    throw new AgentHttpError(0, "The local server did not answer.");
  }
  if (!res.ok) throw await errorFrom(res);
  const body: unknown = await res.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new AgentHttpError(res.status, "The server sent an answer this page does not understand.");
  return parsed.data;
}

/** Parse one NDJSON line into a ChatEvent; null when it is blank, not JSON or not a known event. */
export function parseChatLine(line: string): ChatEvent | null {
  const s = line.trim();
  if (!s) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(s);
  } catch {
    return null;
  }
  const r = ChatEventSchema.safeParse(raw);
  return r.success ? r.data : null;
}

/**
 * POST the message; yield one ChatEvent per valid NDJSON line. Throws AgentHttpError on a non-stream reply
 * (400/404/409 JSON, 501 while the route is a stub). Ends quietly when `signal` aborts.
 */
export async function* streamChat(req: ChatRequest, signal: AbortSignal, onAccepted?: (id: string) => void): AsyncGenerator<ChatEvent, void, undefined> {
  let res: Response;
  try {
    res = await fetch(appPath("/api/agent/chat"), { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(req), signal });
  } catch (e) {
    if (signal.aborted) return;
    throw e instanceof Error && e.name === "AbortError" ? e : new AgentHttpError(0, "The local server did not answer.");
  }
  if (signal.aborted) return;
  const type = res.headers.get("content-type") ?? "";
  if (!res.ok || !res.body || !type.includes("ndjson")) throw await errorFrom(res);
  const id = res.headers.get("x-stash-conversation-id");
  if (id && /^c_[0-9a-f]{32}$/.test(id)) onAccepted?.(id);

  for await (const line of lines(res.body, signal)) {
    const event = parseChatLine(line);
    if (event) yield event;
  }
}

// LoopEvent has no runtime schema. Parse just the events and fields used by the dock.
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
  // Refusals also carry a single NDJSON event, including the server's busy message.
  if (!res.body || !res.headers.get("content-type")?.includes("ndjson")) throw await errorFrom(res);
  const id = res.headers.get("x-stash-loop-id");
  if (res.ok && id) accepted(id);
  for await (const line of lines(res.body, signal)) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    const event = loopUpdates.safeParse(raw);
    if (event.success) yield event.data;
  }
}

export async function stopLoop(id: string) {
  const res = await fetch(appPath(`/api/agent/loop/${encodeURIComponent(id)}/stop`), { method: "POST" });
  if (!res.ok) throw await errorFrom(res);
}

async function* lines(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  // A body that never closes would keep read() pending forever: cancel the reader on abort so read() resolves.
  const onAbort = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", onAbort, { once: true });
  let buf = "";
  try {
    for (;;) {
      if (signal.aborted) return;
      const { value, done } = await reader.read();
      if (signal.aborted) return;
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        yield line;
        if (signal.aborted) return;
      }
    }
    buf += decoder.decode();
    if (buf) yield buf;
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock?.();
  }
}

/** POST /api/generate/estimate. Spends nothing. */
/** POST /api/generate/estimate. `replaces`: the approval key of the card this prices again (B-05); the server retires it. */
export async function estimate(req: GenEstimateRequest, signal?: AbortSignal, replaces?: string): Promise<GenEstimate> {
  const body = replaces ? { ...req, replaces } : req;
  const r = await request(appPath("/api/generate/estimate"), GenEstimateResponseSchema, { method: "POST", body: JSON.stringify(body), signal });
  return r.estimate;
}

/** POST /api/generate/estimate as a preview (W2-1b fix batch 1, W1): the price only; the server mints no approval key. */
export async function previewEstimate(req: GenEstimateRequest, signal?: AbortSignal): Promise<GenEstimate> {
  const r = await request(appPath("/api/generate/estimate"), GenEstimateResponseSchema, { method: "POST", body: JSON.stringify({ ...req, preview: true }), signal });
  return r.estimate;
}

/** GET /api/generate/:approvalKey: the job that key started, or whether it is unused, replaced or unknown (B-05). */
export async function keyStatus(key: string, signal?: AbortSignal): Promise<GenKeyStatus> {
  return (await request(appPath(`/api/generate/${encodeURIComponent(key)}`), GenKeyStatusResponseSchema, { signal, cache: "no-store" })).key;
}

/** GET /api/generate/options: the configured provider's image models and levels (no prices). */
export async function generationOptions(signal?: AbortSignal): Promise<GenOptions> {
  return (await request(appPath("/api/generate/options"), GenOptionsResponseSchema, { signal })).options;
}

/** GET /api/generate/options, read fresh: what is spent today and the daily cap (W1-B2). null from a server that has no cap. */
export async function generationCap(signal?: AbortSignal): Promise<GenCap | null> {
  return (await request(appPath("/api/generate/options"), GenOptionsResponseSchema, { signal, cache: "no-store" })).cap ?? null;
}

/** GET /api/generate/options?canvas=: this canvas's open frame jobs (W1-B2 fix batch 1), read once when it loads. */
export async function openFrameJobs(canvasId: string, signal?: AbortSignal): Promise<GenJob[]> {
  const url = appPath(`/api/generate/options?canvas=${encodeURIComponent(canvasId)}`);
  return (await request(url, GenOptionsResponseSchema, { signal, cache: "no-store" })).open ?? [];
}

/** POST /api/generate. 202 { job }. 409 estimate_changed and 402 cap_exceeded come back as AgentHttpError with `code`. */
export async function generate(req: GenerateRequest, signal?: AbortSignal): Promise<GenJob> {
  const r = await request(appPath("/api/generate"), GenJobResponseSchema, { method: "POST", body: JSON.stringify(req), signal });
  return r.job;
}

/** GET /api/generate/:jobId once. */
export async function getJob(jobId: string, signal?: AbortSignal): Promise<GenJob> {
  const r = await request(appPath(`/api/generate/${encodeURIComponent(jobId)}`), GenJobResponseSchema, { signal });
  return r.job;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new DOMException("Aborted", "AbortError"));
      },
      { once: true },
    );
  });

/** Poll a job until success or failure. `onUpdate` sees every state; the final job is returned. */
export async function pollJob(
  job: GenJob | string,
  opts: { signal?: AbortSignal; intervalMs?: number; maxMs?: number; onUpdate?: (j: GenJob) => void } = {},
): Promise<GenJob> {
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

export async function listConversations(scope: string, signal?: AbortSignal): Promise<Conversation[]> {
  const r = await request(appPath(`/api/agent/conversations?scope=${encodeURIComponent(scope)}`), ConversationsResponseSchema, { signal });
  return r.conversations;
}

/** Thread routes take the scope the dock shows (W1-C fix batch 1): the server answers 404 for a thread of another scope. */
const threadUrl = (id: string, scope: string) => appPath(`/api/agent/conversations/${encodeURIComponent(id)}?scope=${encodeURIComponent(scope)}`);

export async function getConversation(id: string, scope: string, signal?: AbortSignal) {
  return request(threadUrl(id, scope), ConversationResponseSchema, { signal });
}

const RenamedSchema = z.object({ conversation: ConversationSchema });
/** PATCH /api/agent/conversations/:id {title}: the stored conversation with its cleaned title. */
export async function renameConversation(id: string, scope: string, title: string): Promise<Conversation> {
  const r = await request(threadUrl(id, scope), RenamedSchema, { method: "PATCH", body: JSON.stringify({ title }) });
  return r.conversation;
}

export async function deleteConversation(id: string, scope: string): Promise<void> {
  const res = await fetch(threadUrl(id, scope), { method: "DELETE" }).catch(() => null);
  if (!res) throw new AgentHttpError(0, "The local server did not answer.");
  if (!res.ok && res.status !== 404) throw await errorFrom(res);
}

/** The chat models with their live availability (disabled ones carry a reason). */
export async function listModels(signal?: AbortSignal): Promise<AgentModelInfo[]> {
  return (await request(appPath("/api/agent/models"), AgentModelsResponseSchema, { signal })).models;
}
