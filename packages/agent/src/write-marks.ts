import { AsyncLocalStorage } from "node:async_hooks";
import * as Y from "yjs";
import type { Doc } from "yjs";

// Each tool call remembers, per canvas copy, where its own last write there stands (peer.ts): the copy's own Yjs clock
// right after it, and the sync server acknowledgement that covers it. The server acknowledges a connection's messages
// in the order they were sent and stores each update whole or not at all, so the call's writes are on the server
// exactly when that acknowledgement arrives, or, after a reload, when the server's copy reaches the clock. Calls that
// run side by side, or a later write of the same copy by another call, then never change the verdict on this call's.
// A call that reports what an earlier write of the copy made (a placement a repeat finds) notes that as held (noteHeld),
// and is confirmed by the message that carried it, never by writes of other calls still on their way.

/**
 * One tool call's last write to a canvas copy. `clock` is the copy's own clock right after it. `epoch` and `at` name the
 * acknowledgement that covers it: the `at`-th message the server acknowledges on the `epoch`-th connection, or with `at`
 * 0 the sync step 2 of that connection or a later one. `lost` marks a write made after the peer stopped or dropped the
 * copy: it is never sent, so it never reaches the canvas.
 */
export interface WriteMark { clock: number; epoch: number; at: number; lost?: true }

interface CallMarks { writes: Map<Doc, WriteMark>; held: Map<Doc, number> }
const calls = new AsyncLocalStorage<CallMarks>();

/** Runs every handler of `handlers` as its own tool call, with its own write marks. */
export function withWriteMarks<H extends object>(handlers: H): H {
  const all = handlers as Record<string, (...args: unknown[]) => unknown>;
  for (const key of Object.keys(all)) {
    const handler = all[key]!;
    all[key] = (...args: unknown[]) => calls.run({ writes: new Map(), held: new Map() }, () => handler(...args));
  }
  return handlers;
}
/** Notes the running tool call's latest write to `doc`. A lost write stays lost: nothing written after it sends it. */
export function noteWrite(doc: Doc, mark: WriteMark): void {
  const marks = calls.getStore()?.writes;
  if (marks && !marks.get(doc)?.lost) marks.set(doc, mark);
}
/** The running tool call's last write to `doc`, or undefined when it wrote nothing there (or runs outside a call). */
export const writeMark = (doc: Doc): WriteMark | undefined => calls.getStore()?.writes.get(doc);
/**
 * Notes that what the running tool call reports rests on `type` as `doc` holds it now, such as a node an earlier call
 * placed: its confirmation then waits until the sync server holds this copy's own writes in it (peer.ts), and for no
 * other write. What other clients wrote there came from the server, so the server holds it already.
 */
export function noteHeld(doc: Doc, type: Y.AbstractType<unknown> | undefined): void {
  const held = calls.getStore()?.held;
  if (held && type) held.set(doc, Math.max(held.get(doc) ?? 0, ownReach(doc, type)));
}
/** The clock the running tool call's reports rest on in `doc` (noteHeld), or undefined when it noted none. */
export const heldClock = (doc: Doc): number | undefined => calls.getStore()?.held.get(doc);
/** One past the last struct `doc`'s own client wrote that `type` holds now: the type itself, its entries and theirs. */
function ownReach(doc: Doc, type: Y.AbstractType<unknown>): number {
  let reach = 0;
  const visit = (item: Y.Item | null): void => {
    if (!item || item.deleted) return;
    if (item.id.client === doc.clientID) reach = Math.max(reach, item.id.clock + item.length);
    if (item.content instanceof Y.ContentType) walk(item.content.type);
  };
  const walk = (t: Y.AbstractType<unknown>): void => {
    for (const item of t._map.values()) visit(item);
    for (let item = t._start; item; item = item.right) visit(item);
  };
  if (type._item) visit(type._item);
  else walk(type);
  return reach;
}
