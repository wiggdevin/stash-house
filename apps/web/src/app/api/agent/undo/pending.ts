// The durable "undo in progress" state of a canvas receipt, kept on @stash/data's receipt undo marker: written in the
// same store transaction that reverts the receipt's store half, read back by any later undo of the receipt, cleared
// when the receipt is marked undone or its store half is put back. It lets an undo whose canvas restore was not
// confirmed (lost acknowledgement, crash, unreachable sync server) resume later without reverting the store half
// twice, and tells a delivered restore from one that never arrived.
import { isStoreAccessError, UNDO_PENDING_MAX, type ReceiptStore } from "@stash/data";
import { AGENT_CHANGE_ROWS_MAX } from "@stash/schema";
import { randomBytes } from "node:crypto";
import * as Y from "yjs";
import { z } from "zod";

/** Clocks of one restore update (client id -> clock), as `update` below. */
const ClocksSchema = z.record(z.string().regex(/^\d{1,12}$/), z.number().int().positive()).refine((c) => Object.keys(c).length > 0, "no clocks");
/** The most earlier attempts a record keeps the clocks of (`earlier`); one more attempt is refused, never forgotten. */
export const EARLIER_ATTEMPTS_MAX = 32;
/**
 * How long a worker owns the undo it is sending (`attempt`): longer than one canvas connection may stay open after the
 * record is written (withCanvasPeer gives up at 10 s), so no other worker resumes while the update may still arrive.
 */
export const ATTEMPT_LEASE_MS = 30_000;

export const UndoPendingSchema = z.strictObject({
  v: z.literal(1),
  /** When the store half was reverted. */
  at: z.string().min(1).max(40),
  canvasId: z.string().min(1).max(128),
  /**
   * The Yjs clocks the restore update ends at (client id -> clock): proof of delivery on any later copy. An update
   * that writes anything ends past clock 0 for each client it writes, so a clock of 0, or no clock at all, proves
   * nothing: such a record does not read (it is unreadable, below).
   */
  update: ClocksSchema,
  /**
   * The clocks of every earlier restore update this undo sent (an attempt a later one replaced), oldest first. Any of
   * them may still have arrived, so each proves delivery as `update` does. Absent on a record written before it existed.
   */
  earlier: z.array(ClocksSchema).max(EARLIER_ATTEMPTS_MAX).optional(),
  /**
   * The worker sending this record's update: its own random id, and until when (ms since the epoch) it owns the undo.
   * Written with the record, released (`until` set to the time) when that worker's request ends. While it holds, any
   * other request is busy and writes nothing, so no one replaces the record, puts the store half back or marks the
   * receipt while the owner's update may still reach the canvas. Absent on a record written before it existed.
   */
  attempt: z.strictObject({ id: z.string().regex(/^[0-9a-f]{32}$/), until: z.number().int().nonnegative() }).optional(),
  /** The nodes the restore puts back, and the nodes it regroups (for the answer while it is unconfirmed). */
  restored: z.array(z.string().min(1).max(200)),
  reparented: z.array(z.string().min(1).max(200)),
  /** Whether the reverted store half can be put back exactly (all typed changes, no trash restore, `putBack` kept). */
  exact: z.boolean(),
  /**
   * How to put the reverted store half back: typed store changes, oldest first, whose revert writes back the rows
   * exactly as they were right before this undo reverted them (not the receipt's own rows, which a person may have
   * changed since the run). Checked as StoreAgentChanges when used. Absent: the store half is never put back.
   */
  putBack: z.array(z.record(z.string(), z.unknown())).max(AGENT_CHANGE_ROWS_MAX).optional(),
  /**
   * With `putBack`: a digest of the rows it does not name that sat, right after the undo, in a position it writes back
   * (route.ts takenPositions). The put-back is refused when they differ, so a row placed there since is never tied.
   */
  putBackTaken: z.string().min(1).max(100).optional(),
  /**
   * The trash entry this undo restored with its store half, if the request named one. A resume finishes the undo it
   * began, so a request naming any other trash entry while this record stands is refused (route.ts), never ignored.
   */
  trashId: z.string().min(1).max(120).optional(),
});
export type UndoPending = z.infer<typeof UndoPendingSchema> & {
  /** Set only on a record this code cannot read: what was stored, so a replaced record still reads as another one. */
  unreadable?: string;
};

/**
 * The receipt's pending undo, or null when none is under way. A record this code cannot read (another version, or
 * damaged) still means the store half was reverted, because a record is only ever written in the transaction that
 * reverts it: it comes back as a non-exact record with no clocks and `unreadable` set, so the store half is never
 * reverted again or put back, and the restore is planned afresh on the canvas as it is.
 */
export function readUndoPending(receipts: ReceiptStore, receiptId: string): UndoPending | null {
  let raw: Record<string, unknown> | null, why: string;
  // A stored record that does not parse (or is not an object) is still a record: it reads as unreadable, not absent.
  try { raw = receipts.undoPending(receiptId); why = JSON.stringify(raw); } catch (e) {
    if (isStoreAccessError(e)) throw e;
    raw = {}; why = `unreadable: ${e instanceof Error ? e.message : String(e)}`;
  }
  if (raw === null) return null;
  const parsed = UndoPendingSchema.safeParse(raw);
  return parsed.success ? parsed.data : { v: 1, at: "", canvasId: "", update: {}, restored: [], reparented: [], exact: false, unreadable: why.slice(0, 100_000) };
}
/** Most node ids kept per list: they only name what an unconfirmed answer reports, and the record stays small. */
const MAX_IDS = 2000;
/**
 * The pending record of a planned restore update. `putBack` (null: the store half cannot be put back exactly) is
 * dropped, and the record made non-exact, when the record would not fit what the receipt store keeps
 * (UNDO_PENDING_MAX): such a store half is then never put back, which is safe (it stays undone and pending), rather
 * than put back from rows a person may have changed since.
 */
export function pendingOf(
  canvasId: string, update: Uint8Array, restored: readonly string[], reparented: readonly string[],
  putBack: { changes: readonly Record<string, unknown>[]; taken: string } | null, trashId: string | undefined,
  attempt: { id: string; earlier: readonly Record<string, number>[] },
): UndoPending {
  const base = UndoPendingSchema.parse({
    v: 1, at: new Date().toISOString(), canvasId, update: updateClocks(update),
    ...(attempt.earlier.length > 0 ? { earlier: attempt.earlier } : {}), attempt: { id: attempt.id, until: Date.now() + ATTEMPT_LEASE_MS },
    restored: restored.slice(0, MAX_IDS), reparented: reparented.slice(0, MAX_IDS), exact: false, ...(trashId !== undefined ? { trashId } : {}),
  });
  if (putBack === null || putBack.changes.length > AGENT_CHANGE_ROWS_MAX) return base;
  const full = UndoPendingSchema.parse({ ...base, exact: true, putBack: putBack.changes, putBackTaken: putBack.taken });
  return JSON.stringify(full).length <= UNDO_PENDING_MAX ? full : base;
}
/**
 * Whether two records name the same undo attempt (another undo replaces or clears the record). Compared as read,
 * never re-validated: an unreadable record compares by what was stored, and never throws.
 */
export const samePending = (a: UndoPending, b: UndoPending): boolean => JSON.stringify(a) === JSON.stringify(b);
/** Records (or replaces) the pending undo, in the caller's transaction; throws when the receipt is gone or undone. */
export function beginUndoPending(receipts: ReceiptStore, receiptId: string, pending: UndoPending): void {
  if (!receipts.beginUndo(receiptId, pending)) throw new Error(`receipt ${receiptId} could not be marked as being undone`);
}

/** A fresh owner id for one undo request's attempts. */
export const newAttemptId = (): string => randomBytes(16).toString("hex");
/** Whether another request owns the record now: its attempt is held by a different id and has not been released or run out. */
export const ownedElsewhere = (p: UndoPending, own: string, now = Date.now()): boolean =>
  p.attempt !== undefined && p.attempt.id !== own && p.attempt.until > now;
/** Every restore update this record's undo sent: the current one and each earlier one, newest first. */
export const sentClocks = (p: UndoPending): Record<string, number>[] => [p.update, ...[...(p.earlier ?? [])].reverse()];
/** Whether the record knows this attempt's update: its current clocks or one of the earlier ones. */
export function knowsAttempt(p: UndoPending, clocks: Record<string, number>): boolean {
  const key = (c: Record<string, number>) => JSON.stringify(Object.entries(c).sort(([x], [y]) => Number(x) - Number(y)));
  return sentClocks(p).some((c) => key(c) === key(clocks));
}

/** The clocks a Yjs update ends at, per client, as stored in the pending state. */
export function updateClocks(update: Uint8Array): Record<string, number> {
  return Object.fromEntries([...Y.parseUpdateMeta(update).to].map(([client, clock]) => [String(client), clock]));
}
/** Whether an update's clocks can later prove it arrived: it ends past clock 0 for at least one client. */
export const provesDelivery = (update: Uint8Array): boolean => Object.values(updateClocks(update)).some((c) => c > 0);
/**
 * Whether `doc` already holds everything an update ending at these clocks wrote (the update was delivered). Clocks
 * that prove nothing (none, or one at 0 or below) never count as delivered.
 */
export function holdsUpdate(doc: Y.Doc, clocks: Record<string, number>): boolean {
  const entries = Object.entries(clocks);
  if (entries.length === 0 || entries.some(([, clock]) => !Number.isInteger(clock) || clock <= 0)) return false;
  const sv = Y.decodeStateVector(Y.encodeStateVector(doc));
  return entries.every(([client, clock]) => (sv.get(Number(client)) ?? 0) >= clock);
}
