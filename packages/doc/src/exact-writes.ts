import * as Y from "yjs";
import { fromBase64, toBase64 } from "lib0/buffer";

/**
 * The sync server's exact-write protocol, shared by the server and the peers that use it, so the strings live in one
 * place. A writer that connects with `?stash_exact=removals` (the agent's canvas peer) or `?stash_exact=restores` (the
 * undo route's canvas peer) asks the server to refuse any write of its that was made on a canvas older than the one the
 * server holds, in the nodes it touches and the groups, frames and members they depend on. Right before each update (and
 * before its sync step 2 reply on a resume) it sends the state it made that write on, as a stateless message
 * (exactBaseMessage): a Yjs snapshot, its state vector and its deletions, since a deletion leaves no clock. The server
 * keeps that base for the connection's next sync message only. The base is a state of this canvas from before the write:
 * no clock or deletion past what the server holds when the write arrives, and no deletion past its own state vector. On
 * a resume, that is the state before the oldest write the server has not acknowledged. A resumed sync step 2 that
 * deletes anything already removed here needs one, and so does every write that removes (removals) or writes a node
 * (restores). Base or not, an exact write is refused when it depends on anything the server lacks, or when it sets a
 * canvas key without building on its latest value there, a live node or a removed one (two writers filling one key: the
 * first one stored keeps it; a key a person emptied stays empty unless the writer saw it emptied). With a base, it is
 * also refused when a node it depends on, or one that sat under them when the base was taken, changed or left since.
 *
 * A refusal stores nothing and closes the writer's document connection. Hocuspocus sends the peer only the reason, and
 * the provider reports it with code 1000, so the reason is the contract: STALE_REMOVAL_REASON or RESTORE_REFUSED_REASON.
 * EXACT_REFUSED_CODE is the code the server closes with, seen only by the server's own close hooks.
 *
 * A server that checks says so before the writer is synced (exactConfirmedMessage). A server that does not know
 * EXACT_PARAM ignores it and stores every write unchecked, so a writer that is synced without the confirmation must not
 * send its write.
 */
export const EXACT_PARAM = "stash_exact";
export const EXACT_REMOVALS = "removals";
export const EXACT_RESTORES = "restores";
export type ExactWrites = typeof EXACT_REMOVALS | typeof EXACT_RESTORES;
export const EXACT_REFUSED_CODE = 4409;
export const STALE_REMOVAL_REASON = "Canvas removal refused";
export const RESTORE_REFUSED_REASON = "Canvas restore refused";
/** A new prefix for the snapshot base, so an older state-vector base is never read as one (it counts as no base). */
export const EXACT_BASE_PREFIX = "stash_exact_snapshot:";
export const EXACT_CONFIRMED_PREFIX = "stash_exact_ok:";

/** The stateless message that names the state an exact writer's next write was made on: Y.snapshot of that document. */
export const exactBaseMessage = (base: Y.Snapshot): string => EXACT_BASE_PREFIX + toBase64(Y.encodeSnapshot(base));
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const clientId = (n: number) => Number.isSafeInteger(n) && n >= 0;
/** The snapshot an exact base message carries, or null when the payload is not one or does not decode. */
export function readExactBase(payload: string): Y.Snapshot | null {
  if (!payload.startsWith(EXACT_BASE_PREFIX)) return null;
  const text = payload.slice(EXACT_BASE_PREFIX.length);
  if (!text || !BASE64.test(text)) return null;
  try {
    const bytes = fromBase64(text), snap = Y.decodeSnapshot(bytes);
    // A payload that is not a snapshot can decode into something; only one that encodes back to itself is taken.
    const again = Y.encodeSnapshot(snap);
    if (again.length !== bytes.length || again.some((b, i) => b !== bytes[i])) return null;
    for (const [client, clock] of snap.sv) if (!clientId(client) || !clientId(clock)) return null;
    // A deletion leaves no clock, so a document holds only deletions of what it holds: each lies inside the state vector.
    for (const [client, ranges] of snap.ds.clients) {
      const held = snap.sv.get(client) ?? 0;
      if (!clientId(client) || ranges.some((r) => !clientId(r.clock) || !clientId(r.len) || r.len === 0 || r.clock + r.len > held)) return null;
    }
    return snap;
  } catch { return null; }
}
/**
 * The snapshot of a document right before `tr`, read in the transaction's observers or update handler: its state vector
 * then, and every deletion it held then (all of them now, without the ones `tr` made). A writer that sends its base from
 * the update its transaction emits uses this.
 */
export function snapshotBefore(tr: Y.Transaction): Y.Snapshot {
  const now = Y.createDeleteSetFromStructStore(tr.doc.store), made = tr.deleteSet, ds = Y.createDeleteSet();
  for (const [client, ranges] of now.clients) {
    const mine = [...(made.clients.get(client) ?? [])].sort((a, b) => a.clock - b.clock), kept: { clock: number; len: number }[] = [];
    for (const r of ranges) {
      let at = r.clock;
      const end = r.clock + r.len;
      for (const m of mine) {
        if (m.clock + m.len <= at || m.clock >= end) continue;
        if (m.clock > at) kept.push({ clock: at, len: m.clock - at });
        at = Math.max(at, m.clock + m.len);
      }
      if (at < end) kept.push({ clock: at, len: end - at });
    }
    if (kept.length) ds.clients.set(client, kept as never);
  }
  return Y.createSnapshot(ds, new Map(tr.beforeState));
}

/**
 * The canvas meta key where a write names the state vector of the document it was made on: explicit causal state, read
 * by the sync server. A restore (restoreRemovedNodes) writes it in the restore's own transaction; an Undo or Redo through
 * createUndoManager in a transaction right before the step, because Yjs runs the step in a transaction of its own. The
 * structs alone may not show what the writer held: every op writes the canvas meta next to the last meta value its
 * writer held, but when two other peers write the meta at once Yjs keeps one of them, and a write that builds on that one
 * no longer points at the other's ops; and a Yjs Undo or Redo writes no meta at all. The server takes the state vector as
 * held by the writer (bounded by what it holds itself), so a group whose fit change the writer had seen keeps the box the
 * write left, a size set by hand included, rather than being refit.
 *
 * It is the writer's claim, not checked: the server cannot see what a peer received. A false claim can only make the
 * server skip a refit, and every box it then keeps still passes the gate, as any box a plain writer sets directly does.
 * Where a validated exact base exists for the message, the server reads the base instead.
 */
export const RESTORE_BASIS_KEY = "restoredOn";
/** The value written at RESTORE_BASIS_KEY: the standard base64 of `doc`'s state vector now. */
export const restoreBasis = (doc: Y.Doc): string => toBase64(Y.encodeStateVector(doc));
/** The state vector a RESTORE_BASIS_KEY value carries, or null when it is not one exactly as restoreBasis writes it. */
export function readRestoreBasis(value: unknown): Map<number, number> | null {
  if (typeof value !== "string" || !value || !BASE64.test(value)) return null;
  try {
    const bytes = fromBase64(value), sv = Y.decodeStateVector(bytes), again = Y.encodeStateVector(sv);
    if (again.length !== bytes.length || again.some((b, i) => b !== bytes[i])) return null;
    for (const [client, clock] of sv) if (!clientId(client) || !clientId(clock)) return null;
    return sv;
  } catch { return null; }
}

/** The stateless message a sync server sends an exact writer before its sync step 2 reply: this connection is checked. */
export const exactConfirmedMessage = (mode: ExactWrites): string => EXACT_CONFIRMED_PREFIX + mode;
/** The mode a server's confirmation names, or null when the payload is not one. */
export function readExactConfirmed(payload: string): ExactWrites | null {
  if (!payload.startsWith(EXACT_CONFIRMED_PREFIX)) return null;
  const mode = payload.slice(EXACT_CONFIRMED_PREFIX.length);
  return mode === EXACT_REMOVALS || mode === EXACT_RESTORES ? mode : null;
}
