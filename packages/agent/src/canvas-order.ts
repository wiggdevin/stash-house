import type { Doc } from "yjs";

/**
 * Agent writes on one canvas document that depend on what a removal leaves behind run one at a time: a remove_nodes
 * call from its removal through its undo record, any rollback and its sync confirmation, and a placement from reading
 * its stable slots through writing and confirming its node. A call that arrives while another is in flight waits for
 * it, so a placement never reads a slot that a pending removal may still put back, and receipts and refusals come in
 * the order the calls came in. Other canvases are not held up.
 */
const queues = new WeakMap<Doc, { tail: Promise<void>; active: number }>();
const queueOf = (doc: Doc) => { const q = queues.get(doc) ?? { tail: Promise.resolve(), active: 0 }; queues.set(doc, q); return q; };

/**
 * Runs `fn` once the calls ahead of it on this canvas are done. `waited` tells it whether any were: the copy it was
 * handed may then have been replaced by a reload (a refused write), so it takes the canvas again (ready()) before it
 * reads or writes.
 */
export function inCanvasOrder<T>(doc: Doc, fn: (waited: boolean) => Promise<T>): Promise<T> {
  const q = queueOf(doc);
  // with nothing in flight the call starts in this turn, so what it reserves before its first await is visible at once
  const run = q.active === 0 ? fn(false) : q.tail.then(() => fn(true));
  q.active++;
  const done = () => { q.active--; };
  q.tail = run.then(done, done);
  return run;
}

/**
 * A canvas copy that replaces `from` (the peer reloads after the sync server refuses a write) keeps its order: a call
 * queued on the old copy and a call made on the new one wait for each other, so the order belongs to the peer, not to
 * one copy of the canvas.
 */
export function carryCanvasOrder(from: Doc, to: Doc): void {
  queues.set(to, queueOf(from));
}
