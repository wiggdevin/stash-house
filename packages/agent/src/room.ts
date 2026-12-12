import * as Y from "yjs";
import { ToolError } from "./errors";
import type { ToolContext } from "./tools";

/** True for outside-agent (Connect / companion) calls; false for in-app chat. */
export function isOutsideAgent(ctx: ToolContext): boolean {
  return ctx.config.outsideAgent === true || ctx.config.maxCardCanvasBytes !== undefined;
}

function capMessage(kind: "cards" | "writes"): string {
  return kind === "cards"
    ? "canvas is too large for more cards from an outside agent; ask the person to add or tidy cards in Stash House"
    : "canvas is too large for more writes from an outside agent; ask the person to tidy the canvas in Stash House";
}

export interface CanvasCapOptions<T> {
  kind?: "cards" | "writes";
  /**
   * Return true when a probed edit is non-growing, shrinking, or idempotent and should remain allowed even while the
   * canvas is over `maxCardCanvasBytes`.
   */
  allowOverCap?: (probe: { result: T; beforeBytes: number; afterBytes: number }) => boolean;
}

/**
 * Execute a canvas doc mutation under the outside-agent encoded byte cap (`maxCardCanvasBytes`).
 * When a cap is configured, the mutation is probed on a scratch copy of `doc` so the exact post-write encoded size
 * is measured before mutating `doc`. When `maxCardCanvasBytes` is unset (in-app chat), `run(doc)` runs directly.
 */
export function runWithCanvasCap<T>(
  ctx: ToolContext,
  doc: Y.Doc,
  run: (target: Y.Doc) => T,
  opts: CanvasCapOptions<T> = {},
): T {
  const cap = ctx.config.maxCardCanvasBytes;
  if (cap === undefined) return run(doc);

  const beforeState = Y.encodeStateAsUpdate(doc);
  const beforeBytes = beforeState.byteLength;
  const scratch = new Y.Doc();
  let result: T;
  let afterBytes: number;
  try {
    Y.applyUpdate(scratch, beforeState);
    result = run(scratch);
    afterBytes = Y.encodeStateAsUpdate(scratch).byteLength;
  } finally {
    scratch.destroy();
  }

  if (afterBytes > cap && !opts.allowOverCap?.({ result, beforeBytes, afterBytes })) {
    throw new ToolError(capMessage(opts.kind ?? "writes"));
  }
  return run(doc);
}
