// The durable "undo in progress" state of a canvas receipt, kept on @stash/data's receipt undo marker: written in the
// same store transaction that reverts the receipt's store half, read back by any later undo of the receipt, cleared
// when the receipt is marked undone or its store half is put back. It lets an undo whose canvas restore was not
// confirmed (lost acknowledgement, crash, unreachable sync server) resume later without reverting the store half
// twice, and tells a delivered restore from one that never arrived.
import { isStoreAccessError, type ReceiptStore } from "@stash/data";
import * as Y from "yjs";
import { z } from "zod";

export const UndoPendingSchema = z.strictObject({
  v: z.literal(1),
  /** When the store half was reverted. */
  at: z.string().min(1).max(40),
  canvasId: z.string().min(1).max(128),
  /** The Yjs clocks the restore update ends at (client id -> clock): proof of delivery on any later copy. */
  update: z.record(z.string().regex(/^\d{1,12}$/), z.number().int().nonnegative()),
  /** The nodes the restore puts back, and the nodes it regroups (for the answer while it is unconfirmed). */
  restored: z.array(z.string().min(1).max(200)),
  reparented: z.array(z.string().min(1).max(200)),
  /** Whether the reverted store half can be put back exactly (all typed changes, no trash restore). */
  exact: z.boolean(),
});
export type UndoPending = z.infer<typeof UndoPendingSchema>;

/**
 * The receipt's pending undo, or null when none is under way. A record this code cannot read still means the store
 * half was reverted: it comes back as a non-exact record with no clocks, so it is never reverted again or put back.
 */
export function readUndoPending(receipts: ReceiptStore, receiptId: string): UndoPending | null {
  let raw: Record<string, unknown> | null;
  // A stored record that does not parse (or is not an object) is still a record: it reads as unreadable, not absent.
  try { raw = receipts.undoPending(receiptId); } catch (e) { if (isStoreAccessError(e)) throw e; raw = {}; }
  if (raw === null) return null;
  const parsed = UndoPendingSchema.safeParse(raw);
  return parsed.success ? parsed.data : { v: 1, at: "", canvasId: "", update: {}, restored: [], reparented: [], exact: false };
}
/** Most node ids kept per list: they only name what an unconfirmed answer reports, and the record stays small. */
const MAX_IDS = 2000;
/** The pending record of a planned restore update. */
export function pendingOf(canvasId: string, update: Uint8Array, restored: readonly string[], reparented: readonly string[], exact: boolean): UndoPending {
  return UndoPendingSchema.parse({
    v: 1, at: new Date().toISOString(), canvasId, update: updateClocks(update),
    restored: restored.slice(0, MAX_IDS), reparented: reparented.slice(0, MAX_IDS), exact,
  });
}
/** Whether two records name the same undo attempt (another undo replaces or clears the record). */
export const samePending = (a: UndoPending, b: UndoPending): boolean =>
  JSON.stringify(UndoPendingSchema.parse(a)) === JSON.stringify(UndoPendingSchema.parse(b));
/** Records (or replaces) the pending undo, in the caller's transaction; throws when the receipt is gone or undone. */
export function beginUndoPending(receipts: ReceiptStore, receiptId: string, pending: UndoPending): void {
  if (!receipts.beginUndo(receiptId, pending)) throw new Error(`receipt ${receiptId} could not be marked as being undone`);
}

/** The clocks a Yjs update ends at, per client, as stored in the pending state. */
export function updateClocks(update: Uint8Array): Record<string, number> {
  return Object.fromEntries([...Y.parseUpdateMeta(update).to].map(([client, clock]) => [String(client), clock]));
}
/** Whether `doc` already holds everything an update ending at these clocks wrote (the update was delivered). */
export function holdsUpdate(doc: Y.Doc, clocks: Record<string, number>): boolean {
  const entries = Object.entries(clocks);
  if (entries.length === 0) return false;
  const sv = Y.decodeStateVector(Y.encodeStateVector(doc));
  return entries.every(([client, clock]) => (sv.get(Number(client)) ?? 0) >= clock);
}
