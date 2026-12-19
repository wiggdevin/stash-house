import * as Y from "yjs";
import { ToolError } from "./errors";
import type { ToolContext } from "./tools";

export const isOutsideAgent = (ctx: ToolContext): boolean => ctx.config.outsideAgent === true || ctx.config.maxCardCanvasBytes !== undefined;
export const isOwnerAutonomous = (ctx: ToolContext): boolean => ctx.config.ownerAutonomy === true && !isOutsideAgent(ctx);
interface CanvasCapOptions<T> { kind?: "cards" | "writes"; allowOverCap?: (probe: { result: T; beforeBytes: number; afterBytes: number }) => boolean; }

export function runWithCanvasCap<T>(ctx: ToolContext, doc: Y.Doc, run: (target: Y.Doc) => T, opts: CanvasCapOptions<T> = {}): T {
  const cap = ctx.config.maxCardCanvasBytes;
  if (cap === undefined) return run(doc);
  const beforeState = Y.encodeStateAsUpdate(doc), beforeBytes = beforeState.byteLength, scratch = new Y.Doc({ gc: doc.gc });
  let result: T, afterBytes: number;
  try {
    Y.applyUpdate(scratch, beforeState); scratch.clientID = doc.clientID;
    result = run(scratch); afterBytes = Y.encodeStateAsUpdate(scratch).byteLength;
  } finally { scratch.destroy(); }
  if (afterBytes > cap && !opts.allowOverCap?.({ result, beforeBytes, afterBytes }))
    throw new ToolError(opts.kind === "cards" ? "canvas is too large for more cards from an outside agent; ask the person to add or tidy cards in Stash House" : "canvas is too large for more writes from an outside agent; ask the person to tidy the canvas in Stash House");
  return run(doc);
}
