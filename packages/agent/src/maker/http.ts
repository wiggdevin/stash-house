/**
 * Shared helpers for the maker agent handlers. A leaf module: it imports nothing from `../tools`, so a maker module
 * can use it without the lazy import that `../tools` needs (tools.ts imports the maker modules).
 */
import type { Doc } from "yjs";
import { ToolError } from "../errors";
import type { ToolContext } from "../tools";

/** The canvas doc and id; throws outside a canvas conversation. */
export function needCanvas(ctx: ToolContext): { doc: Doc; canvasId: string } {
  if (ctx.config.scope.type !== "canvas" || !ctx.canvas) throw new ToolError("this tool works only in a canvas conversation");
  return { doc: ctx.canvas, canvasId: ctx.config.scope.canvasId };
}

/** Calls the web API; a non-2xx answer throws its `error` text (a 501 says the part is not available yet). */
export async function call<T = any>(ctx: ToolContext, path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await ctx.api(path, init);
  } catch {
    throw new ToolError("the Stash House web API is not reachable");
  }
  const body: any = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = typeof body?.error === "string" ? body.error.slice(0, 300) : `HTTP ${res.status}`;
    throw new ToolError(res.status === 501 ? `${msg} (this part of Stash is not available yet)` : msg);
  }
  return body as T;
}
