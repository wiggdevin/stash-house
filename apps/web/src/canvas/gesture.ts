/**
 * Gesture helpers for the canvas host (pure, except `beginGesture`, which tunes the undo manager): one undo step per
 * gesture and marquee hit testing. Canvas audit 2026-12-07, frictions 2 and 10.
 */
import * as Y from "yjs";
import { clampZoom, type Rect, type Viewport } from "./viewport";

/**
 * Makes everything until the returned `end()` one undo step. A drag writes on every pointer move; Y.UndoManager merges
 * writes less than `captureTimeout` (500ms) apart, so a slow drag with a pause split into several steps (audit #10).
 * The gesture starts a fresh step, merges every write in it, and the next edit starts a new step again. Called while
 * a step is already open it does nothing, so a discrete action inside another one never splits it.
 */
export function beginGesture(um: Y.UndoManager | null | undefined): () => void {
  // Inside an open step (a gesture, or an action wrapping another): join it; only the outer end closes it (canvas audit W05).
  if (!um || um.captureTimeout === Number.POSITIVE_INFINITY) return () => {};
  um.stopCapturing();
  const timeout = um.captureTimeout;
  um.captureTimeout = Number.POSITIVE_INFINITY;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    um.captureTimeout = timeout;
    um.stopCapturing();
  };
}

/** A move gesture: one undo step while it runs; `takeBack` puts it back when it does not settle. */
export interface MoveGesture {
  /** Close the undo step (as `beginGesture`'s end). */
  end: () => void;
  /**
   * Put back every key this gesture wrote (review of 04e5fca, BLOCK 4): its start value is written again, except where
   * a peer wrote the key since (the peer's value stays). No undo runs on the live document, so a peer's concurrent
   * write to the same key can never leave it empty. The gesture leaves no undo step, older steps stay undoable, and
   * the redo history from before the gesture comes back (WARN 5). Call before `end`.
   */
  takeBack: () => void;
}

type DeleteSet = Parameters<typeof Y.mergeDeleteSets>[0][number];
type StackItem = { insertions: DeleteSet; deletions: DeleteSet };
type Written = { map: Y.Map<unknown>; key: string; had: boolean; start: unknown; item: unknown; peer?: { value: unknown } };
/** The Yjs item that holds a map key's value now: which write the key shows (internal, stable since Yjs 13). */
const itemAt = (map: Y.Map<unknown>, key: string) => (map as unknown as { _map: Map<string, unknown> })._map.get(key);
const isGone = (map: Y.Map<unknown>) => !!(map as unknown as { _item: { deleted: boolean } | null })._item?.deleted;
/**
 * A peer's latest write to a map key in a remote transaction, whether it won the key or lost it to a concurrent write
 * of ours. A losing write is integrated left of the winner and deleted, but its content is still there while observers
 * run (Yjs collects it after them), so its value can be read. Null when its value is gone: a write that already lost
 * to ours on the sync server reaches us collected (the server's doc collects before it relays), and Yjs keeps nothing.
 */
function peerWrite(map: Y.Map<unknown>, key: string, tr: Y.Transaction, self: number): { value: unknown } | null {
  for (let it = itemAt(map, key) as Y.Item | null; it; it = it.left as Y.Item | null) {
    if (!(it instanceof Y.Item) || it.id.client === self || it.id.clock < (tr.beforeState.get(it.id.client) ?? 0)) continue;
    return it.content instanceof Y.ContentDeleted ? null : { value: it.content.getContent().at(-1) };
  }
  return null;
}

/**
 * `beginGesture` for a move, plus a record of what it writes: for each node key the gesture writes (with `origin`, in
 * `roots`), the value before its first write and the write that is the gesture's last.
 */
export function beginMoveGesture(doc: Y.Doc, um: Y.UndoManager | null | undefined, origin: unknown, roots: readonly Y.Map<unknown>[]): MoveGesture {
  const stack = um?.undoStack.length ?? 0;
  const redo = um ? um.redoStack.slice() : [];
  const end = beginGesture(um);
  const written = new Map<string, Written>();
  const ids = new WeakMap<Y.Map<unknown>, number>();
  let next = 0;
  const watch = (events: Y.YEvent<any>[], tr: Y.Transaction) => {
    if (!tr.local) {
      // A peer's write to a key this gesture wrote: its value is the one the take-back keeps (BLOCK 4).
      for (const e of events) {
        const map = e.target;
        if (!(e instanceof Y.YMapEvent) || !(map instanceof Y.Map) || !ids.has(map)) continue;
        for (const key of e.keysChanged) {
          const w = written.get(`${ids.get(map)}:${key}`);
          const peer = w && peerWrite(map, w.key, tr, doc.clientID);
          if (w && peer) w.peer = peer;
        }
      }
      return;
    }
    if (tr.origin !== origin) return;
    for (const e of events) {
      const map = e.target;
      if (!(map instanceof Y.Map) || roots.includes(map)) continue;
      if (!ids.has(map)) ids.set(map, next++);
      for (const [key, ch] of e.changes.keys) {
        const k = `${ids.get(map)}:${key}`;
        let w = written.get(k);
        if (!w) written.set(k, (w = { map, key, had: ch.action !== "add", start: ch.oldValue, item: null }));
        w.item = itemAt(map, key);
      }
    }
  };
  for (const r of roots) r.observeDeep(watch);
  let watching = true;
  const stop = () => {
    // takeBack and then end both stop; Yjs logs an error for a second unobserve.
    if (watching) for (const r of roots) r.unobserveDeep(watch);
    watching = false;
  };
  let done = false;
  return {
    end: () => {
      stop();
      end();
    },
    takeBack: () => {
      if (done) return;
      done = true;
      stop();
      // Only keys whose value is still this gesture's write (a peer's winning write stays as it is). Where a peer wrote
      // the key during the gesture but our write won it, or we wrote over it later, the peer's value is put back; when
      // that value reached us already collected, the start value is (the document stays valid either way).
      const back = [...written.values()].filter((w) => !isGone(w.map) && itemAt(w.map, w.key) === w.item);
      if (back.length) {
        doc.transact(() => {
          for (const w of back) {
            if (w.peer) w.map.set(w.key, w.peer.value);
            else if (w.had) w.map.set(w.key, w.start);
            else w.map.delete(w.key);
          }
        }, origin);
      }
      if (!um) return;
      // The gesture's step (its writes and the restoring ones, one capture) leaves the stack. Its items are folded
      // into the neighbouring steps instead of dropped: Yjs refuses to restore a key past a write no step knows, so
      // without this the older step (and the kept redo step) could no longer take that key back.
      if (um.undoStack.length === stack + 1) {
        const g = um.undoStack.pop() as unknown as StackItem;
        const fold = (s: StackItem | undefined) => {
          if (!s) return;
          s.insertions = Y.mergeDeleteSets([s.insertions, g.insertions]);
          s.deletions = Y.mergeDeleteSets([s.deletions, g.deletions]);
        };
        fold(um.undoStack.at(-1) as unknown as StackItem | undefined);
        fold(redo.at(-1) as unknown as StackItem | undefined);
      }
      // The gesture's first write cleared the redo history and let its items be collected; bring both back.
      if (redo.length && !um.redoStack.length) {
        um.redoStack = redo;
        doc.transact((tr) => {
          for (const s of redo as unknown as StackItem[]) {
            Y.iterateDeletedStructs(tr, s.deletions, (item) => {
              if (item instanceof Y.Item) item.keep = true;
            });
          }
        });
      }
    },
  };
}

/** A node's box for hit testing: centre (left, top) and size, as on canvas nodes and frames. */
export interface HitBox {
  type?: string;
  id: string;
  left: number;
  top: number;
  width: number;
  height: number;
  scaleX?: number;
  scaleY?: number;
  visible?: boolean;
  locked?: boolean;
}

/** The normalised rectangle between two points. */
export function rectFrom(a: { x: number; y: number }, b: { x: number; y: number }): Rect {
  return { left: Math.min(a.x, b.x), top: Math.min(a.y, b.y), right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y) };
}

/** Ids of the boxes a marquee (world rect) touches, in input order. Hidden and locked boxes are never picked. */
export function marqueeHits(r: Rect, boxes: readonly HitBox[]): string[] {
  const out: string[] = [];
  const frames: string[] = [];
  for (const b of boxes) {
    if (b.visible === false || b.locked) continue;
    const w = b.width * (b.scaleX || 1);
    const h = b.height * (b.scaleY || 1);
    const l = b.left - w / 2;
    const t = b.top - h / 2;
    if (l < r.right && l + w > r.left && t < r.bottom && t + h > r.top) (b.type === "frame" ? frames : out).push(b.id);
  }
  // A mixed drag targets references. Shift preserves explicitly selected frames.
  return out.length ? out : frames;
}

/** Union of two id lists, first list first, no repeats. */
export const unionIds = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];

type Pt = { x: number; y: number };
const mid = (a: Pt, b: Pt) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * Two-finger pinch (canvas audit #5): the viewport for fingers that started at `a0`, `b0` (with viewport `start`) and are
 * now at `a1`, `b1`, all in host coordinates. Zoom follows the finger spread; the world point that was under the start
 * midpoint stays under the current midpoint, so the same gesture also pans.
 */
export function pinchViewport(start: Viewport, a0: Pt, b0: Pt, a1: Pt, b1: Pt): Viewport {
  const d0 = dist(a0, b0);
  const zoom = clampZoom(d0 > 0 ? (start.zoom * dist(a1, b1)) / d0 : start.zoom);
  const m0 = mid(a0, b0);
  const m1 = mid(a1, b1);
  const w = { x: (m0.x - start.x) / start.zoom, y: (m0.y - start.y) / start.zoom };
  return { zoom, x: m1.x - w.x * zoom, y: m1.y - w.y * zoom };
}
