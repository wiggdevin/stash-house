import { AsyncLocalStorage } from "node:async_hooks";
import type { Doc } from "yjs";

// Each tool call remembers, per canvas copy, how far its own writes took that copy's Yjs clock (the copy's own client
// id). A copy's writes reach the sync server in clock order and each update is stored whole or not at all, so the call's
// writes are on the server exactly when the server's copy reaches that mark. Calls that run side by side, or a later
// write of the same call's copy by another call, then never change the verdict on this call's writes.

const calls = new AsyncLocalStorage<Map<Doc, number>>();

/** Runs every handler of `handlers` as its own tool call, with its own write marks. */
export function withWriteMarks<H extends object>(handlers: H): H {
  const all = handlers as Record<string, (...args: unknown[]) => unknown>;
  for (const key of Object.keys(all)) {
    const handler = all[key]!;
    all[key] = (...args: unknown[]) => calls.run(new Map(), () => handler(...args));
  }
  return handlers;
}
/** Notes that the running tool call wrote `doc` up to `clock`, the copy's own clock right after the write. */
export function noteWrite(doc: Doc, clock: number): void {
  calls.getStore()?.set(doc, clock);
}
/** How far the running tool call's own writes took `doc`, or undefined when it wrote nothing there (or runs outside a call). */
export const writeMark = (doc: Doc): number | undefined => calls.getStore()?.get(doc);
