/**
 * Canvas UI (owner: C). Contract: CanvasHost renders one canvas doc (workspace-scoped name) from the sync server,
 * culls off-screen nodes, switches level of detail by screen size, renders item nodes through
 * KIND_RENDERERS[kind].Card / .Sheet, writes only through @stash/doc ops, and installs window.stash.canvas.
 */
export const SYNC_URL = process.env.NEXT_PUBLIC_STASH_SYNC_URL ?? "ws://127.0.0.1:5331";

import type { CanvasAuthority } from "./sync-grant";

export interface CanvasHostProps {
  canvasId: string;
  authority?: CanvasAuthority;
}

/** Library-side entry: place an item on the most recent (or given) canvas; resolves to its URL. See place-on-canvas.ts. */
export { placeOnCanvas, type PlaceOnCanvasOptions } from "./place-on-canvas";
export { canvasPath, recentCanvasId } from "./recent";
