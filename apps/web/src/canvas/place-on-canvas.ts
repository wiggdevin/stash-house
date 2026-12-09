"use client";
/**
 * placeOnCanvas(itemId, canvasId?): put a library item on a canvas from anywhere in the app (grid, item page), with
 * no canvas mounted. Opens its own sync connection to `project:<canvasId>`, waits for the server state (so the free
 * spot sees every node already there), places the item at the free spot nearest the middle of the content with
 * placeItemFree (no overlap), waits until the server has the write, then disconnects. Resolves to the canvas URL.
 *
 * canvasId defaults to the canvas this browser opened last (recent.ts), else "main".
 */
import { appPath } from "@stash/schema";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { canvasDocName, createCanvasDoc, LOCAL, listItemNodes, placeItemFree } from "@stash/doc";
import { fetchItem } from "./CanvasNode";
import { contentRect } from "./cull";
import { CANVAS_ID_RE, canvasPath, recentCanvasId } from "./recent";
import { cacheFromSummary, summaryFromItem } from "./summary";
import { syncUrl } from "./useCanvasDoc";

export interface PlaceOnCanvasOptions {
  /** Give up when the whole call (item fetch, sync, acknowledged write) takes longer than this many ms (default 10000). */
  timeoutMs?: number;
  /** Sync server URL; default NEXT_PUBLIC_STASH_SYNC_URL, else ws://127.0.0.1:5331. */
  syncUrl?: string;
}

export async function placeOnCanvas(itemId: string, canvasId?: string, opts: PlaceOnCanvasOptions = {}): Promise<string> {
  if (appPath("/") !== "/") throw new Error("Canvas connections are disabled until workspace sync is ready");
  const id = canvasId ?? recentCanvasId();
  if (!CANVAS_ID_RE.test(id)) throw new Error(`placeOnCanvas: bad canvas id ${JSON.stringify(id)}`);
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const url = opts.syncUrl ?? syncUrl();
  // One deadline for the whole call: every step races the time that is left.
  const deadline = Date.now() + timeoutMs;
  const left = () => Math.max(0, deadline - Date.now());
  const abort = new AbortController();

  const item = await withTimeout(fetchItem(itemId, abort.signal), left(), "placeOnCanvas: the item did not load in time", abort);
  if (!item) throw new Error(`placeOnCanvas: item ${itemId} not found`);
  const summary = summaryFromItem(item);

  const doc = createCanvasDoc();
  let provider: HocuspocusProvider | null = null;
  try {
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        provider = new HocuspocusProvider({
          url,
          name: canvasDocName(id),
          document: doc,
          onSynced: ({ state }) => state && resolve(),
          onAuthenticationFailed: ({ reason }) => reject(new Error(`placeOnCanvas: the sync server refused the canvas (${reason})`)),
        });
      }),
      left(),
      `placeOnCanvas: the sync server at ${url} did not answer`,
    );
    const p = provider as unknown as HocuspocusProvider;
    const r = contentRect(listItemNodes(doc));
    const near = r ? { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 } : { x: 0, y: 0 };
    placeItemFree(doc, { itemId: summary.id, itemKind: summary.kind, x: near.x, y: near.y, cache: cacheFromSummary(summary) }, LOCAL);
    let check = () => {};
    try {
      await withTimeout(
        new Promise<void>((resolve) => {
          check = () => {
            if (!p.hasUnsyncedChanges) resolve();
          };
          p.on("unsyncedChanges", check);
          check();
        }),
        left(),
        "placeOnCanvas: the sync server did not confirm the write",
      );
    } finally {
      p.off("unsyncedChanges", check);
    }
    return canvasPath(id);
  } finally {
    (provider as HocuspocusProvider | null)?.destroy();
    doc.destroy();
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string, abort?: AbortController): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>(
      (_, reject) =>
        (t = setTimeout(() => {
          abort?.abort();
          reject(new Error(message));
        }, ms)),
    ),
  ]).finally(() => clearTimeout(t));
}
