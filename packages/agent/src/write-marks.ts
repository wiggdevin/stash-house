import { AsyncLocalStorage } from "node:async_hooks";
import type { Doc } from "yjs";

// Each tool call remembers, per canvas copy, where its own last write there stands (peer.ts): the copy's own Yjs clock
// right after it, and the sync server acknowledgement that covers it. The server acknowledges a connection's messages
// in the order they were sent and stores each update whole or not at all, so the call's writes are on the server
// exactly when that acknowledgement arrives, or, after a reload, when the server's copy reaches the clock. Calls that
// run side by side, or a later write of the same copy by another call, then never change the verdict on this call's.

/**
 * One tool call's last write to a canvas copy. `clock` is the copy's own clock right after it. `epoch` and `at` name the
 * acknowledgement that covers it: the `at`-th message the server acknowledges on the `epoch`-th connection, or with `at`
 * 0 the sync step 2 of that connection or a later one. `lost` marks a write made after the peer stopped or dropped the
 * copy: it is never sent, so it never reaches the canvas.
 */
export interface WriteMark { clock: number; epoch: number; at: number; lost?: true }

const calls = new AsyncLocalStorage<Map<Doc, WriteMark>>();

/** Runs every handler of `handlers` as its own tool call, with its own write marks. */
export function withWriteMarks<H extends object>(handlers: H): H {
  const all = handlers as Record<string, (...args: unknown[]) => unknown>;
  for (const key of Object.keys(all)) {
    const handler = all[key]!;
    all[key] = (...args: unknown[]) => calls.run(new Map(), () => handler(...args));
  }
  return handlers;
}
/** Notes the running tool call's latest write to `doc`. A lost write stays lost: nothing written after it sends it. */
export function noteWrite(doc: Doc, mark: WriteMark): void {
  const marks = calls.getStore();
  if (marks && !marks.get(doc)?.lost) marks.set(doc, mark);
}
/** The running tool call's last write to `doc`, or undefined when it wrote nothing there (or runs outside a call). */
export const writeMark = (doc: Doc): WriteMark | undefined => calls.getStore()?.get(doc);
