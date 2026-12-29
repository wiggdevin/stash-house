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
