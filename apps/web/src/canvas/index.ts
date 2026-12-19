import type { CanvasAuthority } from "./sync-grant";

export const SYNC_URL = process.env.NEXT_PUBLIC_STASH_SYNC_URL ?? "ws://127.0.0.1:5331";

export interface CanvasHostProps {
  canvasId: string;
  authority?: CanvasAuthority;
}

export { placeOnCanvas, type PlaceOnCanvasOptions } from "./place-on-canvas";
export { canvasPath, recentCanvasId } from "./recent";
export {
  addPicksToCanvas, START_CANVAS_PICKS_MAX, StartCanvasError, startCanvasWithPicks,
  type CanvasPick, type StartCanvasOptions, type StartCanvasReceipt, type StartCanvasReceiptPick, type StartCanvasResult,
} from "./start-canvas";
