// The durable "undo in progress" state of a canvas receipt, kept on @stash/data's receipt undo marker: written in the
// same store transaction that reverts the receipt's store half, read back by any later undo of the receipt, cleared
// when the receipt is marked undone or its store half is put back. It lets an undo whose canvas restore was not
// confirmed (lost acknowledgement, crash, unreachable sync server) resume later without reverting the store half
// twice, and tells a delivered restore from one that never arrived.
import { isStoreAccessError, UNDO_PENDING_MAX, type ReceiptStore, type Store } from "@stash/data";
import { AGENT_CHANGE_ROWS_MAX } from "@stash/schema";
import { randomBytes } from "node:crypto";
import * as Y from "yjs";
import { z } from "zod";

/** Clocks of one restore update (client id -> clock), as `update` below. */
const ClocksSchema = z.record(z.string().regex(/^\d{1,12}$/), z.number().int().positive()).refine((c) => Object.keys(c).length > 0, "no clocks");
/** The most earlier attempts a record keeps the clocks of (`earlier`); one more attempt is refused, never forgotten. */
export const EARLIER_ATTEMPTS_MAX = 32;
/**
 * How long an attempt owns the record (`attempt`) without a renewal. The owning request renews it every
 * ATTEMPT_RENEW_MS while it runs (route.ts renewAttempt), so only a request that stopped, crashed or stalled past the
 * lease loses it, and a lapsed attempt is never renewed. The lease is wall-clock time, which the workers of one host
 * share. It keeps other requests from resuming while the owner may still send; it cannot call back an update the owner
 * already handed to the sync server, which may still be applied after the lease ends. That update's clocks stay in the
 * record (`update`, then `earlier`), so a resume that finds it counts the restore delivered.
 */
export const ATTEMPT_LEASE_MS = 30_000;
/** How often the owning request renews its lease: a third of it, so two renewals can be late before it lapses. */
export const ATTEMPT_RENEW_MS = 10_000;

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
   * The request sending this record's update: its own random id, and until when (ms since the epoch) it owns the undo.
   * Written with the record, renewed while that request runs, and released (`until` set to the time) when it ends,
   * each in one store transaction that first reads the record and changes it only while it still names that request
   * and has not lapsed. While it holds, any other request is busy and writes nothing. Every write of the record is
   * conditional on the record its writer read, in the same transaction (route.ts), so a request whose attempt lapsed
   * and was taken over writes nothing more. Absent on a record written before it existed.
   */
  attempt: z.strictObject({ id: z.string().regex(/^[0-9a-f]{32}$/), until: z.number().int().nonnegative() }).optional(),
  /** The nodes the restore puts back, and the nodes it regroups (for the answer while it is unconfirmed). */
  restored: z.array(z.string().min(1).max(200)),
  reparented: z.array(z.string().min(1).max(200)),
  /** The nodes this undo leaves as they are because someone changed them, so a resume still says partly undone. */
  kept: z.array(z.string().min(1).max(400)).max(200).optional(),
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
   * With `putBack`: a digest of every row it names, as the undo left them (route.ts rowsLeft: read right after the whole
   * store half was reverted, identities, order changes and stamps included). The put-back is refused when they differ.
   * A put-back names only the rows each revert owns (#11 d48518e), so a row one revert wrote last may be named only by
   * a change whose own revert ran before it: the state people could see is read once, after all of them.
   */
  putBackLeft: z.string().min(1).max(100).optional(),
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
  putBack: { changes: readonly Record<string, unknown>[]; taken: string; left: string } | null, trashId: string | undefined,
  attempt: { id: string; earlier: readonly Record<string, number>[] }, kept: readonly string[] = [],
): UndoPending {
  const base = UndoPendingSchema.parse({
    v: 1, at: new Date().toISOString(), canvasId, update: updateClocks(update),
    ...(attempt.earlier.length > 0 ? { earlier: attempt.earlier } : {}), attempt: { id: attempt.id, until: Date.now() + ATTEMPT_LEASE_MS },
    restored: restored.slice(0, MAX_IDS), reparented: reparented.slice(0, MAX_IDS), exact: false, ...(trashId !== undefined ? { trashId } : {}),
    ...(kept.length > 0 ? { kept: [...new Set(kept)].slice(0, 200) } : {}),
  });
  if (putBack === null || putBack.changes.length > AGENT_CHANGE_ROWS_MAX) return base;
  const full = UndoPendingSchema.parse({ ...base, exact: true, putBack: putBack.changes, putBackTaken: putBack.taken, putBackLeft: putBack.left });
  return JSON.stringify(full).length <= UNDO_PENDING_MAX ? full : base;
}
/**
 * Whether two records name the same undo attempt (another undo replaces or clears the record). Compared as read,
 * never re-validated: an unreadable record compares by what was stored, and never throws. With `own`, the lease end of
 * an attempt both name as this request's is left out: only this request renews or releases its own attempt.
 */
export function samePending(a: UndoPending, b: UndoPending, own?: string): boolean {
  const mine = (p: UndoPending) => own !== undefined && p.attempt?.id === own;
  const bare = (p: UndoPending) => (mine(a) && mine(b) ? { ...p, attempt: { id: own } } : p);
  return JSON.stringify(bare(a)) === JSON.stringify(bare(b));
}
/** Records (or replaces) the pending undo, in the caller's transaction; throws when the receipt is gone or undone. */
export function beginUndoPending(receipts: ReceiptStore, receiptId: string, pending: UndoPending): void {
  if (!receipts.beginUndo(receiptId, pending)) throw new Error(`receipt ${receiptId} could not be marked as being undone`);
}

/** A fresh owner id for one undo request's attempts. */
export const newAttemptId = (): string => randomBytes(16).toString("hex");
/** Whether another request owns the record now: its attempt is held by a different id and has not been released or run out. */
export const ownedElsewhere = (p: UndoPending, own: string, now = Date.now()): boolean =>
  p.attempt !== undefined && p.attempt.id !== own && p.attempt.until > now;
/**
 * Sets the lease end of this request's attempt, in one store transaction that reads the record first: only while the
 * record still names this request's attempt and that attempt has not lapsed. A record another request took over, put
 * back or finished is left exactly as it is, and none is ever written where there is none (the read and the write hold
 * the same write lock, so no other request commits between them).
 */
export function setOwnLease(store: Store, receipts: ReceiptStore, receiptId: string, own: string, until: () => number): void {
  store.transaction(() => {
    const now = readUndoPending(receipts, receiptId);
    if (!now?.attempt || now.attempt.id !== own || now.attempt.until <= Date.now()) return;
    if (!receipts.beginUndo(receiptId, { ...now, attempt: { id: own, until: until() } })) throw new Error("the pending undo could not be renewed");
  });
}
/** Keeps this request's attempt from lapsing while the request runs. A renewal that fails leaves the lease as it was. */
export function renewAttempt(store: Store, receipts: ReceiptStore, receiptId: string, own: string): void {
  try { setOwnLease(store, receipts, receiptId, own, () => Date.now() + ATTEMPT_LEASE_MS); } catch { /* the lease runs as it was */ }
}
/**
 * Ends this request's ownership of the receipt's pending record, if it still owns it, so another request may resume
 * at once. Its canvas connections are closed by now, but an update it handed to the sync server may still be applied
 * after this (the server can still be handling that connection's messages). The record keeps that update's clocks, so
 * a resume that finds it counts the restore delivered, and the server's exact check refuses it if the canvas changed
 * past the state it was planned on. A release that fails leaves the attempt to run out on its own (ATTEMPT_LEASE_MS).
 */
export function releaseAttempt(store: Store, receipts: ReceiptStore, receiptId: string, own: string): void {
  try { setOwnLease(store, receipts, receiptId, own, () => Date.now()); } catch { /* runs out on its own */ }
}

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
