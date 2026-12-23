"use client";
import {
  addPicksToCanvas, START_CANVAS_PICKS_MAX, StartCanvasError, startCanvasWithPicks,
  type CanvasPick, type StartCanvasReceipt,
} from "./start-canvas";

export type CanvasTarget = { title: string } | { canvasId: string } | { receipt: StartCanvasReceipt };

const key = ({ itemId, part }: CanvasPick) => JSON.stringify([itemId, part ?? null]);

/** Return the caller's picks, including any local identity, but send only item/part to the canvas. */
export async function batchCanvasPicks<T extends CanvasPick>(
  picks: readonly T[], target: CanvasTarget, progress: (processed: number, total: number) => void, signal: AbortSignal,
) {
  let receipt = "receipt" in target ? target.receipt : undefined;
  const placed: T[] = [], failed: { pick: T; reason: string }[] = [];
  const title = "title" in target ? target.title : receipt?.title;
  let offset = 0, stopped: string | undefined;
  progress(0, picks.length);
  while (offset < picks.length && !signal.aborted) {
    const batch = picks.slice(offset, offset + START_CANVAS_PICKS_MAX);
    const input = batch.map(({ itemId, part }) => ({ itemId, part: part ?? null }));
    try {
      const id = receipt?.registered ? receipt.canvasId : "canvasId" in target ? target.canvasId : undefined;
      const result = id !== undefined
        ? await addPicksToCanvas(id, input, receipt, { signal })
        : await startCanvasWithPicks({ title: title ?? "", picks: input, receipt }, { signal });
      receipt = result.receipt;
    } catch (e) {
      if (e instanceof StartCanvasError) receipt = e.receipt;
      stopped = signal.aborted ? "Canceled" : (e instanceof Error && e.message) || "Canvas unavailable";
    }

    // The flat result only carries item IDs. A whole item and its parts can have different outcomes.
    const states = new Map(receipt?.picks.map((p) => [key(p), p]));
    for (const pick of batch) {
      const entry = states.get(key(pick));
      if (entry?.state === "placed") placed.push(pick);
      else failed.push({ pick, reason: stopped ?? entry?.reason ?? "Placement unconfirmed" });
    }
    offset += batch.length;
    if (stopped) break;
    progress(offset, picks.length);
  }
  for (const pick of picks.slice(offset)) failed.push({ pick, reason: stopped ?? "Canceled" });
  return { placed, failed, receipt };
}
