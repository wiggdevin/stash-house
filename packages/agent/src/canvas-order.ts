import type { Doc } from "yjs";

/**
 * Agent writes on one canvas document that depend on what a removal leaves behind run one at a time: a remove_nodes
 * call from its removal through its undo record, any rollback and its sync confirmation, and a placement from reading
 * its stable slots through writing and confirming its node. A call that arrives while another is in flight waits for
 * it, so a placement never reads a slot that a pending removal may still put back, and receipts and refusals come in
 * the order the calls came in. Other canvases are not held up.
 */
const queues = new WeakMap<Doc, { tail: Promise<void>; active: number }>();

export function inCanvasOrder<T>(doc: Doc, fn: () => Promise<T>): Promise<T> {
  const q = queues.get(doc) ?? { tail: Promise.resolve(), active: 0 };
  queues.set(doc, q);
  // with nothing in flight the call starts in this turn, so what it reserves before its first await is visible at once
  const run = q.active === 0 ? fn() : q.tail.then(fn);
  q.active++;
  const done = () => { q.active--; };
  q.tail = run.then(done, done);
  return run;
}
