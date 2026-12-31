import { TOOL_FAILURE_REASONS, type ToolFailure } from "@stash/schema";

type FailureTag = { code?: string; status?: number };
/** A tool error whose message is ours (safe to show the model). `failure` is what the agent log keeps of why. */
export class ToolError extends Error {
  readonly failure?: FailureTag;
  constructor(message: string, options?: ErrorOptions & { failure?: FailureTag }) { super(message, options); this.failure = options?.failure; }
}
/**
 * The sync server refused a write of this peer (`reason` is the server's close reason) and stored none of it, or the
 * connection dropped before it confirmed an exact removal. The peer's canvas copy is reloaded on its next ready().
 */
export class CanvasWriteRefused extends ToolError {
  constructor(readonly reason: string, message: string) { super(message, { failure: { code: "canvas_write_refused" } }); }
}
/**
 * What a thrown value says about a failed call: the code and status it carries (its own, or its cause's), our message
 * for classifying it, and for an error that is not ours its class name. Never throws.
 */
export function failureOf(error: unknown): ToolFailure {
  try {
    let at: unknown = error, tag: ToolFailure = {}, errorClass: unknown;
    for (let depth = 0; depth < 4 && at instanceof Error; depth++, at = at.cause) {
      const own = at as Error & { failure?: FailureTag; code?: unknown; status?: unknown };
      if (!(at instanceof ToolError)) errorClass ??= at.constructor?.name === "DOMException" ? at.name : at.constructor?.name;
      const code = own.failure?.code ?? own.code, status = own.failure?.status ?? own.status;
      if (code !== undefined || status !== undefined) { tag = { code, status }; break; }
    }
    return { ...tag, errorClass, ...(error instanceof ToolError ? { message: error.message } : {}) };
  } catch { return {}; }
}

/** A key plain enough to repeat: other keys and quoted words are the caller's own text, which a log must not read as ours. */
const PLAIN_KEY = /^[A-Za-z_][\w-]{0,39}$/;
/** Which inputs a bad-input `detail` names: the route's text, or its first issues as `path: reason`. Empty when it names none. */
function badInputDetail(detail: unknown): string {
  const issue = (i: any): string => {
    const at = (Array.isArray(i?.path) ? i.path : []).map((k: unknown) => (typeof k === "number" || (typeof k === "string" && PLAIN_KEY.test(k)) ? k : "…")).join(".");
    const keys: unknown[] = i?.code === "unrecognized_keys" && Array.isArray(i.keys) ? i.keys : [];
    const why = keys.length ? `does not take ${keys.slice(0, 5).map((k) => (typeof k === "string" && PLAIN_KEY.test(k) ? `"${k}"` : "…")).join(", ")}` : typeof i?.message === "string" ? i.message : "";
    return at && why ? `${at}: ${why}` : why;
  };
  const text = typeof detail === "string" ? detail : (Array.isArray(detail) ? detail : []).slice(0, 3).map(issue).filter(Boolean).join("; ");
  // brackets and control characters go first, so taking them out cannot put together a phrase the later steps look for.
  // Quoted words stay when they are one plain word; the last two keep a detail from reading as the MCP SDK's own refusal in the log.
  return text.replace(/[{}[\]\u0000-\u001f\u007f]+/g, " ").replace(/"([^"]*)"/g, (all, word: string) => (/^[\w./-]{1,60}$/.test(word) ? all : '"…"'))
    .replace(/input validation error/gi, "invalid input").replace(/ at (?!(?:most|least)\b)(?=[\w.])/g, " at: ").trim().slice(0, 200);
}
/**
 * What a refused web API call says: the route's own message, and for a "bad input" which input it was, so the next
 * call can put it right. That answer is logged as invalid_input, whatever words its detail happens to hold.
 */
export function webRefusal(body: unknown, status: number): { message: string; code?: string } {
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const message = typeof b.error === "string" ? b.error.slice(0, 2000) : `HTTP ${status}`, code = typeof b.code === "string" ? b.code : undefined;
  const why = status === 400 && /^bad input\b/.test(message) ? badInputDetail(b.detail) : "";
  return why ? { message: `${message} (${why})`, code: code && Object.hasOwn(TOOL_FAILURE_REASONS, code) ? code : "invalid_input" } : { message, code };
}
