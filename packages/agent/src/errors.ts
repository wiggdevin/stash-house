import type { ToolFailure } from "@stash/schema";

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

/** A bad-input `detail`: the route's text, or its first issues as `path: message`, short and without braces. */
export function inputDetail(detail: unknown): string {
  const issues = Array.isArray(detail) ? detail : [];
  const text = typeof detail === "string" ? detail
    : issues.slice(0, 3).map((i) => {
      const at = Array.isArray(i?.path) ? i.path.filter((k: unknown) => typeof k === "string" || typeof k === "number").join(".") : "";
      const msg = typeof i?.message === "string" ? i.message : "";
      return at && msg ? `${at}: ${msg}` : msg;
    }).filter(Boolean).join("; ");
  return text.replace(/[{}\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200) || "unknown error";
}
/**
 * What a refused web API call says: the route's own message, and for a "bad input" which input it was, so the next
 * call can put it right. That answer keeps the code invalid_input, whatever words its detail happens to hold.
 */
export function webRefusal(body: unknown, status: number): { message: string; code?: string } {
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const message = typeof b.error === "string" ? b.error.slice(0, 2000) : `HTTP ${status}`, code = typeof b.code === "string" ? b.code : undefined;
  if (status !== 400 || b.detail === undefined || !/^bad input\b/.test(message)) return { message, code };
  return { message: `${message} (${inputDetail(b.detail)})`, code: code ?? "invalid_input" };
}
