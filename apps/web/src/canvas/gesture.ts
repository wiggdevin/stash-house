import * as Y from "yjs";
import { clampZoom, type Rect, type Viewport } from "./viewport";

export function beginGesture(um: Y.UndoManager | null | undefined): () => void {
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

interface MoveGesture { end: () => void; takeBack: () => void }
type DeleteSet = Parameters<typeof Y.mergeDeleteSets>[0][number];
type StackItem = { insertions: DeleteSet; deletions: DeleteSet };
type Written = { map: Y.Map<unknown>; key: string; had: boolean; start: unknown; item: unknown; peer?: { value: unknown } };

const itemAt = (map: Y.Map<unknown>, key: string) => (map as unknown as { _map: Map<string, unknown> })._map.get(key);
const isGone = (map: Y.Map<unknown>) => !!(map as unknown as { _item: { deleted: boolean } | null })._item?.deleted;

function peerWrite(map: Y.Map<unknown>, key: string, tr: Y.Transaction, self: number): { value: unknown } | null {
  for (let it = itemAt(map, key) as Y.Item | null; it; it = it.left as Y.Item | null) {
    if (!(it instanceof Y.Item) || it.id.client === self || it.id.clock < (tr.beforeState.get(it.id.client) ?? 0)) continue;
    return it.content instanceof Y.ContentDeleted ? null : { value: it.content.getContent().at(-1) };
  }
  return null;
}

export function beginMoveGesture(doc: Y.Doc, um: Y.UndoManager | null | undefined, origin: unknown, roots: readonly Y.Map<unknown>[]): MoveGesture {
  const stack = um?.undoStack.length ?? 0;
  const redo = um ? um.redoStack.slice() : [];
  const end = beginGesture(um);
  const written = new Map<string, Written>();
  const ids = new WeakMap<Y.Map<unknown>, number>();
  let next = 0, watching = true, done = false;
  const watch = (events: Y.YEvent<any>[], tr: Y.Transaction) => {
    if (!tr.local) {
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
        const w = written.get(k) ?? { map, key, had: ch.action !== "add", start: ch.oldValue, item: null };
        w.item = itemAt(map, key);
        written.set(k, w);
      }
    }
  };
  for (const r of roots) r.observeDeep(watch);
  const stop = () => {
    if (watching) for (const r of roots) r.unobserveDeep(watch);
    watching = false;
  };
  return {
    end: () => { stop(); end(); },
    takeBack: () => {
      if (done) return;
      done = true;
      stop();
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

interface HitBox {
  type?: string; id: string; left: number; top: number; width: number; height: number;
  scaleX?: number; scaleY?: number; visible?: boolean; locked?: boolean;
}

export const rectFrom = (a: { x: number; y: number }, b: { x: number; y: number }): Rect => ({
  left: Math.min(a.x, b.x), top: Math.min(a.y, b.y), right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y),
});

export function marqueeHits(r: Rect, boxes: readonly HitBox[]): string[] {
  const out: string[] = [], frames: string[] = [];
  for (const b of boxes) {
    if (b.visible === false || b.locked) continue;
    const w = b.width * (b.scaleX || 1), h = b.height * (b.scaleY || 1);
    const l = b.left - w / 2, t = b.top - h / 2;
    if (l < r.right && l + w > r.left && t < r.bottom && t + h > r.top) (b.type === "frame" ? frames : out).push(b.id);
  }
  return out.length ? out : frames;
}

export const unionIds = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];

type Pt = { x: number; y: number };
export function pinchViewport(start: Viewport, a0: Pt, b0: Pt, a1: Pt, b1: Pt): Viewport {
  const d0 = Math.hypot(a0.x - b0.x, a0.y - b0.y);
  const zoom = clampZoom(d0 > 0 ? (start.zoom * Math.hypot(a1.x - b1.x, a1.y - b1.y)) / d0 : start.zoom);
  const wx = ((a0.x + b0.x) / 2 - start.x) / start.zoom;
  const wy = ((a0.y + b0.y) / 2 - start.y) / start.zoom;
  return { zoom, x: (a1.x + b1.x) / 2 - wx * zoom, y: (a1.y + b1.y) / 2 - wy * zoom };
}
