import { MessageType, Server, type Hocuspocus, type Connection, type Document } from "@hocuspocus/server";
import { createDecoder, readVarString, readVarUint } from "lib0/decoding";
import * as Y from "yjs";
import {
  EXACT_BASE_PREFIX, EXACT_PARAM, EXACT_REFUSED_CODE, EXACT_REMOVALS, EXACT_RESTORES, RESTORE_REFUSED_REASON, STALE_REMOVAL_REASON,
  initDoc, readExactBase, refitStaleGroups, staleGroupsAfterUpdate, updateProblem, parseDocumentName, UPDATE_REFUSED_REASON,
  type DocumentIdentity, type ExactWrites, type LayerSourceItem,
} from "@stash/doc";
import { openPlaceProblem, readRemoteOpen, type RemoteOpen, type StoreScope } from "@stash/schema";
import { checkSyncGrant, recheckSyncGrant, getIdentityStore, getLibrary, hasCanvasDocument, requireCanvasPhase, runInTransaction, Store, type IdentityStore, type CheckedGrant, type SyncMode } from "@stash/data";
import { appendUpdate, compactDoc, loadDocState, openCanvasDb, type CanvasDb } from "./store";

export interface SyncServerOptions {
  identity?: IdentityStore; mode?: SyncMode; canonicalOrigin?: string; port: number; dbPath: string;
  address?: string; allowedOrigins?: string[]; resolveItem?: (itemId: string, scope: StoreScope) => LayerSourceItem | null;
}
export interface SyncServerHandle { port: number; stop(): Promise<void>; hocuspocus: Hocuspocus; db: CanvasDb; }

export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_ALLOWED_ORIGINS = ["http://127.0.0.1:5330", "http://localhost:5330"];
export const OBSERVE_PARAM = "stash_access", OBSERVE_VALUE = "observe";
/**
 * Exact writers (see @stash/doc exact-writes.ts). `stash_exact=removals` is the agent's canvas peer: each update of
 * its that removes a canvas node or group is checked against its base. `stash_exact=restores` is the undo route's
 * canvas peer: each update of its that writes a canvas node, group or member is checked against its base, in sync
 * step 2 as well. A refusal closes the connection with 4409 and stores nothing. The names below stay for the tests
 * and peers that import them from here.
 */
export { EXACT_BASE_PREFIX, EXACT_PARAM, EXACT_REMOVALS, EXACT_RESTORES, RESTORE_REFUSED_REASON, STALE_REMOVAL_REASON, exactBaseMessage, readExactBase } from "@stash/doc";
export const EXACT_VALUE = EXACT_REMOVALS;

export function allowedOrigins(env: string | undefined = process.env.STASH_SYNC_ORIGINS): string[] {
  const list = (env ?? "").split(",").map((s) => s.trim().replace(/\/+$/, "").toLowerCase()).filter(Boolean);
  return list.length ? list : DEFAULT_ALLOWED_ORIGINS;
}

type Context = { grant: CheckedGrant; identity: DocumentIdentity; observe?: true; exact?: ExactWrites };
type Runtime = { identity: IdentityStore; mode: SyncMode; db: CanvasDb; gate: DocumentGate; resolveItem: (id: string, scope: StoreScope) => LayerSourceItem | null };
const runtimes = new WeakMap<Hocuspocus, Runtime>();

class DocumentGate {
  private tails = new Map<string, Promise<void>>();
  async enter(name: string): Promise<() => void> {
    const prior = this.tails.get(name) ?? Promise.resolve();
    let finish!: () => void;
    const tail = new Promise<void>((r) => { finish = r; });
    this.tails.set(name, tail);
    await prior;
    return () => { finish(); if (this.tails.get(name) === tail) this.tails.delete(name); };
  }
}

const denied = (): never => { throw new Error("canvas authority refused"); };
const fail = (msg: string, code: number, reason: string): never => { throw Object.assign(new Error(msg), { code, reason }); };
const asYDoc = (doc: Document | null): Y.Doc => doc as unknown as Y.Doc;
const hasPending = (doc: Y.Doc) => doc.store.pendingStructs !== null || doc.store.pendingDs !== null;
const updateAlreadyApplied = (doc: Y.Doc, update: Uint8Array) => { try { return Y.snapshotContainsUpdate(Y.snapshot(doc), update); } catch { return false; } };

function checked(rt: Runtime, ctx: Context | undefined, name: string): Context {
  const id = parseDocumentName(name);
  if (!ctx || !id || ctx.identity.name !== id.name || ctx.grant.workspaceId !== id.workspaceId ||
      ctx.grant.canvasId !== id.canvasId || !recheckSyncGrant(rt.identity, ctx.grant, rt.mode) || !hasCanvasDocument(rt.identity, id)) return denied();
  return { grant: ctx.grant, identity: id, ...(ctx.observe === true ? { observe: true as const } : {}), ...(ctx.exact ? { exact: ctx.exact } : {}) };
}

type Struct = Y.Item | Y.GC;
type Place = { name: "artboards" | "sections"; key: string; path: string[] };
const structsOf = (doc: Y.Doc, client: number): Struct[] => (doc.store.clients.get(client) ?? []) as Struct[];
/** The index of the struct that holds `clock`, or of the first one after it. */
function structIndex(structs: Struct[], clock: number): number {
  let lo = 0, hi = structs.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (structs[mid]!.id.clock + structs[mid]!.length <= clock) lo = mid + 1; else hi = mid; }
  return lo;
}
const structAt = (doc: Y.Doc, id: Y.ID): Struct | null => {
  const structs = structsOf(doc, id.client), s = structs[structIndex(structs, id.clock)];
  return s && s.id.clock <= id.clock ? s : null;
};
/** The canvas entry an item belongs to (its top-level key in artboards or sections) and its path in it, or null. */
function placeOf(doc: Y.Doc, item: Y.Item): Place | null {
  const path: string[] = [];
  for (let it = item; ;) {
    const parent = it.parent;
    if (!(parent instanceof Y.AbstractType)) return null;
    const up = parent._item;
    if (up === null) {
      const name = parent === doc.getMap("artboards") ? "artboards" : parent === doc.getMap("sections") ? "sections" : null;
      return name && it.parentSub !== null ? { name, key: it.parentSub, path: path.reverse() } : null;
    }
    path.push(it.parentSub ?? "[]");
    it = up;
  }
}
const entryOf = (p: Place) => `${p.name}/${p.key}`;
type Decoded = { structs: ReturnType<typeof Y.decodeUpdate>["structs"]; ds: { clients: Map<number, { clock: number; len: number }[]> } };
/** The update's structs and delete set, or null when it does not decode (updateProblem refuses such an update). */
function decode(update: Uint8Array): Decoded | null {
  try { const d = Y.decodeUpdate(update); return { structs: d.structs, ds: { clients: d.ds.clients } }; } catch { return null; }
}
/**
 * The update without the deletions this document holds already: what a sync step 2 brings that is new here. A step 2
 * carries the writer's whole delete set, every removal it ever saw included, so only the ranges over values live here,
 * or past this document's state (values the update itself brings), are kept.
 */
function newDeletions(doc: Y.Doc, decoded: Decoded): Decoded {
  const clients = new Map<number, { clock: number; len: number }[]>();
  for (const [client, ranges] of decoded.ds.clients) {
    const structs = structsOf(doc, client), last = structs[structs.length - 1], state = last ? last.id.clock + last.length : 0, kept: { clock: number; len: number }[] = [];
    for (const r of ranges) {
      const end = r.clock + r.len;
      for (let i = structIndex(structs, r.clock); i < structs.length && structs[i]!.id.clock < end; i++) {
        const st = structs[i]!, from = Math.max(r.clock, st.id.clock), to = Math.min(end, st.id.clock + st.length);
        if (st instanceof Y.Item && !st.deleted) kept.push({ clock: from, len: to - from });
      }
      if (end > state) kept.push({ clock: Math.max(r.clock, state), len: end - Math.max(r.clock, state) });
    }
    if (kept.length) clients.set(client, kept);
  }
  return { structs: decoded.structs, ds: { clients } };
}

/**
 * What an update from an exact writer removes, and the first problem with it that the update alone shows. Null when it
 * removes no canvas entry: such updates are not checked. An entry of artboards or sections that the update deletes
 * must still be live here (a person did not remove it first). Under it, at any depth, every live value must be deleted
 * whole by the same update (nothing under it changed that the writer had not seen, such as a person's move or content
 * appended to a struct the writer holds); a map key is walked through its older values, because a person who replaces
 * or deletes a value leaves the writer's value one step left. And nothing in artboards or sections that the update
 * deletes may be deleted here already: not under a removed entry (a person removed a checklist row first), not in the
 * removal's other writes, which replace values the writer holds (a member's group, a surviving group's box), and not in
 * a node a person removed first (its values are gone here). Structs count by every clock they span, because Yjs merges
 * adjacent structs of one client. `written` names the other entries the update writes to.
 */
function inspectRemoval(doc: Y.Doc, decoded: Decoded): { problem: string | null; removed: string[]; written: Set<string> } | null {
  const ds = decoded.ds;
  if (ds.clients.size === 0) return null;
  const ranges = new Map([...ds.clients].map(([client, items]) => [client, [...items].sort((a, b) => a.clock - b.clock)]));
  const touched = (item: Y.Item) =>
    (ranges.get(item.id.client) ?? []).some((r) => r.clock < item.id.clock + item.length && item.id.clock < r.clock + r.len);
  const whole = (item: Y.Item) => {
    const end = item.id.clock + item.length;
    let at = item.id.clock;
    for (const r of ranges.get(item.id.client) ?? []) {
      if (r.clock > at) break;
      at = Math.max(at, r.clock + r.len);
      if (at >= end) return true;
    }
    return false;
  };
  /** The first value under a removed `item` that the update deletes though it is deleted here, or leaves live. */
  const changedUnder = (item: Y.Item): string | null => {
    if (!(item.content instanceof Y.ContentType)) return null;
    const type = item.content.type;
    const visit = (child: Y.Item, at: string): string | null => {
      if (child.deleted) return touched(child) ? `${at} (already removed or replaced here)` : null;
      if (!whole(child)) return at;
      const deeper = changedUnder(child);
      return deeper ? `${at}.${deeper}` : null;
    };
    for (const [key, last] of type._map) {
      for (let child: Y.Item | null = last; child !== null; child = child.left instanceof Y.Item ? child.left : null) {
        const problem = visit(child, key);
        if (problem) return problem;
      }
    }
    for (let child = type._start, i = 0; child !== null; child = child.right, i++) {
      const problem = visit(child, String(i));
      if (problem) return problem;
    }
    return null;
  };
  const removed: string[] = [], written = new Set<string>(), found = (problem: string) => ({ problem, removed, written });
  for (const name of ["artboards", "sections"] as const) {
    for (const [key, last] of doc.getMap(name)._map) {
      for (let item: Y.Item | null = last; item !== null; item = item.left instanceof Y.Item ? item.left : null) {
        if (!touched(item)) continue;
        if (item.deleted) return found(`${name}/${key} was already removed`);
        removed.push(`${name}/${key}`);
        const changed = changedUnder(item);
        if (changed) return found(`${name}/${key} changed at ${changed}`);
      }
    }
  }
  if (!removed.length) return null;
  for (const [client, rs] of ranges) {
    const structs = structsOf(doc, client);
    for (const r of rs) {
      for (let i = structIndex(structs, r.clock); i < structs.length && structs[i]!.id.clock < r.clock + r.len; i++) {
        const s = structs[i]!;
        if (!(s instanceof Y.Item)) return found("a value this removal deletes was in a node removed here first");
        const at = placeOf(doc, s);
        if (!at) continue; // the document's meta: every op writes it, so it is never evidence
        if (s.deleted) return found(at.path.length ? `${entryOf(at)} changed at ${at.path.join(".")} (already removed or replaced here)` : `${entryOf(at)} was already removed`);
        written.add(entryOf(at));
      }
    }
  }
  for (const s of decoded.structs) {
    if (!(s instanceof Y.Item)) continue;
    if (typeof s.parent === "string") { if ((s.parent === "artboards" || s.parent === "sections") && s.parentSub !== null) written.add(`${s.parent}/${s.parentSub}`); continue; }
    const ref = s.origin ?? s.rightOrigin ?? (s.parent instanceof Y.ID ? s.parent : null), t = ref ? structAt(doc, ref) : null;
    const at = t instanceof Y.Item ? placeOf(doc, t) : null;
    if (at) written.add(entryOf(at));
  }
  return { problem: null, removed, written };
}

/**
 * Why an update from a writer that asked for exact removals (EXACT_PARAM) removes a canvas entry this server no longer
 * holds as that writer saw it, from the update alone, or null (see inspectRemoval). A redundant or stale removal would
 * still carry the writer's clock, which is the evidence an undo record relies on; refusing it keeps the peer's edit
 * and leaves the writer's clock unseen.
 */
export function staleRemovalProblem(doc: Y.Doc, update: Uint8Array): string | null {
  const decoded = decode(update);
  return decoded ? inspectRemoval(doc, decoded)?.problem ?? null : null;
}

const ROOTS = ["artboards", "sections"] as const;
type RootName = (typeof ROOTS)[number];
const rootName = (doc: Y.Doc, t: unknown): RootName | null => (t === doc.getMap("artboards") ? "artboards" : t === doc.getMap("sections") ? "sections" : null);
const entriesOf = (ids: Iterable<string>): Set<string> => new Set([...ids].flatMap((id) => ROOTS.map((n) => `${n}/${id}`)));
const idOf = (entry: string) => entry.slice(entry.indexOf("/") + 1);
/** The last value written at a map key, read from the struct itself, so it works on a map deleted in this transaction. */
function rawValue(type: Y.AbstractType<unknown>, key: string): unknown {
  const it = type._map.get(key);
  if (!it || !(it.content instanceof Y.ContentAny)) return undefined;
  return it.content.arr[it.content.arr.length - 1];
}
/** The parentId of the entry last written at `id` (live, or deleted in the running transaction), or null. */
function rawParentOf(doc: Y.Doc, id: string): string | null {
  for (const name of ROOTS) {
    const it = doc.getMap(name)._map.get(id);
    if (it && it.content instanceof Y.ContentType) { const p = rawValue(it.content.type, "parentId"); if (typeof p === "string") return p; }
  }
  return null;
}
const parentOf = (doc: Y.Doc, id: string): string | null => {
  for (const name of ROOTS) { const m = doc.getMap(name).get(id); if (m instanceof Y.Map) { const p = m.get("parentId"); return typeof p === "string" ? p : null; } }
  return null;
};

/**
 * A node removed from a loaded canvas: its entry, the Yjs id of its map (a writer whose base holds that clock knew the
 * node), its parent chain at the time, the history step that removed it and that step's first new clock per client
 * (a writer whose base holds any of them received the step, and with it the removal).
 */
interface Removal { entry: string; id: string; client: number; clock: number; chain: string[]; step: number; marks: [number, number][] }
const MAX_REMOVALS = 20_000;
/**
 * What this server saw happen to a loaded canvas, step by step (one step per transaction): when each client's clocks
 * arrived, and every node or group removed, with what it sat in. A removal leaves no clock in Yjs, so this is how the
 * server tells a removal an exact writer had not received yet, and whether a group a restore puts back had its members
 * changed since it was removed. Kept in memory while the document is loaded, and started after it loads; at most
 * MAX_REMOVALS removals are kept (the oldest go first).
 */
export class CanvasHistory {
  step = 0;
  private readonly arrivals = new Map<number, [number, number][]>();
  readonly removals: Removal[] = [];
  readonly removedAt = new Map<string, number>();
  constructor(doc: Y.Doc) { doc.on("afterTransaction", (tr: Y.Transaction) => this.note(doc, tr)); }
  private note(doc: Y.Doc, tr: Y.Transaction): void {
    const step = ++this.step, marks: [number, number][] = [];
    tr.afterState.forEach((after, client) => {
      const before = tr.beforeState.get(client) ?? 0;
      if (after <= before) return;
      marks.push([client, before]);
      const list = this.arrivals.get(client);
      if (list) list.push([before, step]); else this.arrivals.set(client, [[before, step]]);
    });
    Y.iterateDeletedStructs(tr, tr.deleteSet, (s) => {
      if (!(s instanceof Y.Item) || s.parentSub === null || !(s.content instanceof Y.ContentType)) return;
      const name = rootName(doc, s.parent);
      if (!name) return;
      const chain: string[] = [];
      for (let p = rawValue(s.content.type, "parentId"); typeof p === "string" && chain.length < 4 && !chain.includes(p); p = rawParentOf(doc, p)) chain.push(p);
      const entry = `${name}/${s.parentSub}`;
      this.removedAt.set(entry, step);
      this.removals.push({ entry, id: s.parentSub, client: s.id.client, clock: s.id.clock, chain, step, marks });
    });
    if (this.removals.length > MAX_REMOVALS) this.removals.splice(0, this.removals.length - MAX_REMOVALS);
  }
  /** The first clock of `client` that arrived after `step`, or null when none did. */
  firstClockAfter(client: number, step: number): number | null {
    for (const [clock, at] of this.arrivals.get(client) ?? []) if (at > step) return clock;
    return null;
  }
}
const histories = new WeakMap<Y.Doc, CanvasHistory>();

/** The entries an update writes inside (a value set or deleted under them) and the canvas keys it sets an entry at. */
function writesOf(doc: Y.Doc, decoded: Decoded): { written: Set<string>; created: Place[] } {
  const written = new Set<string>(), created: Place[] = [];
  for (const [client, items] of decoded.ds.clients) {
    const structs = structsOf(doc, client);
    for (const r of items)
      for (let i = structIndex(structs, r.clock); i < structs.length && structs[i]!.id.clock < r.clock + r.len; i++) {
        const s = structs[i]!, at = s instanceof Y.Item ? placeOf(doc, s) : null;
        if (at) written.add(entryOf(at));
      }
  }
  for (const s of decoded.structs) {
    if (!(s instanceof Y.Item)) continue;
    if (typeof s.parent === "string") {
      if ((s.parent === "artboards" || s.parent === "sections") && s.parentSub !== null) { created.push({ name: s.parent, key: s.parentSub, path: [] }); written.add(`${s.parent}/${s.parentSub}`); }
      continue;
    }
    const ref = s.origin ?? s.rightOrigin ?? (s.parent instanceof Y.ID ? s.parent : null), t = ref ? structAt(doc, ref) : null;
    const at = t instanceof Y.Item ? placeOf(doc, t) : null;
    if (!at) continue;
    written.add(entryOf(at));
    // Next to a canvas entry (its origin or right origin): a value set at the same key, which Yjs encodes without its
    // parent once the key held one before, as when a restore puts a node back where it was removed.
    if (at.path.length === 0 && (s.origin !== null || s.rightOrigin !== null)) created.push(at);
  }
  return { written, created };
}

/**
 * The ids a write depends on: each seed, its parent and every ancestor up to its top (a group, or a node in none), and
 * everything under those tops: a group's members, their frame layers and attached parts. A group's box is fitted to all
 * of them, and an undo record keeps that box and the space each member takes, so a change to any of them that the
 * writer had not seen makes its write, or the record it leaves, wrong. Read on every document given (the live one, and
 * the one with the write applied, so a restored node's parent counts too).
 */
function dependencyTree(docs: Y.Doc[], seeds: Iterable<string>): Set<string> {
  const ids = new Set<string>(), tops = new Set<string>();
  for (const seed of seeds) {
    ids.add(seed);
    let at = seed;
    const chain = new Set([seed]);
    for (let i = 0; i < 4; i++) {
      let up: string | null = null;
      for (const d of docs) up ??= parentOf(d, at);
      if (up === null || chain.has(up)) break;
      chain.add(up);
      ids.add(up);
      at = up;
    }
    tops.add(at);
  }
  const children = new Map<string, Set<string>>();
  for (const d of docs)
    for (const name of ROOTS)
      for (const [id, m] of d.getMap(name)) {
        const p = m instanceof Y.Map ? m.get("parentId") : undefined;
        if (typeof p === "string") { const set = children.get(p); if (set) set.add(id); else children.set(p, new Set([id])); }
      }
  const queue = [...tops], walked = new Set(tops);
  while (queue.length) for (const c of children.get(queue.pop()!) ?? []) if (!walked.has(c)) { walked.add(c); ids.add(c); queue.push(c); }
  return ids;
}

/**
 * Why a write from an exact writer (see EXACT_PARAM) was made on a canvas older than the one this server holds, or null.
 * `base` is the state vector of the document the writer made it on, sent right before it (EXACT_BASE_PREFIX).
 * - removals: an update that removes a node or group must pass staleRemovalProblem and come with a base.
 * - restores: an update that writes any node, group or member must come with a base, and no key it sets a node at may
 *   hold anything past the base, live or deleted (a peer put the node back and removed it again, or placed another).
 * Then, for both: nothing may have changed past the base in the nodes it depends on (dependencyTree of what it removes,
 * sets and writes inside, with the ids each takes in both maps), and none of them that the writer knew may have been
 * removed in a step the writer had not received (`history`, when the server keeps one for this document).
 * `syncStep2`: the update is a sync step 2, so the deletions held here already are left out (newDeletions).
 */
export function exactWriteProblem(
  doc: Y.Doc, update: Uint8Array, base: Uint8Array | null, kind: ExactWrites, history?: CanvasHistory, opts: { syncStep2?: boolean } = {},
): string | null {
  const what = kind === EXACT_RESTORES ? "restore" : "removal", whole = decode(update);
  if (!whole) return null;
  const decoded = opts.syncStep2 ? newDeletions(doc, whole) : whole;
  const removal = inspectRemoval(doc, decoded);
  if (removal?.problem) return removal.problem;
  const writes = kind === EXACT_RESTORES ? writesOf(doc, decoded) : null;
  if (!removal && !(writes && writes.written.size)) return null;
  if (!base) return `this ${what} came without the canvas state it was made on`;
  const seen = Y.decodeStateVector(base), past = (s: { id: Y.ID; length: number }) => s.id.clock + s.length > (seen.get(s.id.client) ?? 0);
  for (const at of writes?.created ?? [])
    for (let it: Y.Item | null = doc.getMap(at.name)._map.get(at.key) ?? null; it !== null; it = it.left instanceof Y.Item ? it.left : null)
      if (past(it)) return `${entryOf(at)} was written here after the state this ${what} was made on`;
  const seeds = new Set([...(removal?.removed ?? []), ...(removal?.written ?? []), ...(writes?.written ?? [])].map(idOf));
  const merged = new Y.Doc();
  try {
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(doc));
    Y.applyUpdate(merged, update);
    const ids = dependencyTree(hasPending(merged) ? [doc] : [doc, merged], seeds), involved = entriesOf(ids);
    for (const [client, structs] of doc.store.clients) {
      const clock = seen.get(client) ?? 0;
      for (let i = structs.length - 1; i >= 0; i--) {
        const s = structs[i]!;
        if (s.id.clock + s.length <= clock) break;
        if (!(s instanceof Y.Item) || s.deleted) continue;
        const at = placeOf(doc, s);
        if (at && involved.has(entryOf(at))) return `${entryOf(at)} has a change this ${what} did not see`;
      }
    }
    for (const r of history?.removals ?? []) {
      if ((seen.get(r.client) ?? 0) <= r.clock) continue; // the writer never knew this node
      if (r.marks.some(([client, first]) => (seen.get(client) ?? 0) > first)) continue; // it received the step that removed it
      if (ids.has(r.id) || r.chain.some((p) => ids.has(p))) return `${r.entry} was removed here after the state this ${what} was made on`;
    }
    return null;
  } finally { merged.destroy(); }
}
/** exactWriteProblem for the agent's removals, without the server's history of the document (unit tests). */
export function exactRemovalProblem(doc: Y.Doc, update: Uint8Array, base: Uint8Array | null): string | null {
  return exactWriteProblem(doc, update, base, EXACT_REMOVALS);
}

function pendingJobItem(rt: Runtime, ctx: Context, itemId: string): boolean {
  const g = ctx.grant;
  return g.purpose === "job" && g.jobId !== null && !!rt.identity.db.prepare(
    "SELECT 1 FROM generation_jobs WHERE workspace_id=? AND requester_id=? AND canvas_id=? AND id=? AND item_id=? AND status IN ('initiated','in_progress')",
  ).get(g.workspaceId, g.userId, g.canvasId, g.jobId, itemId);
}

function append(rt: Runtime, ctx: Context, update: Uint8Array, reservedItem?: string): void {
  if (ctx.observe === true) return denied();
  runInTransaction(rt.identity.db, () => {
    checked(rt, ctx, ctx.identity.name);
    if (reservedItem && !pendingJobItem(rt, ctx, reservedItem)) return denied();
    appendUpdate(rt.db, ctx.identity, update);
  });
}

function captureUpdates<T>(doc: Y.Doc, fn: () => T): { value: T; delta: Uint8Array | null } {
  const emitted: Uint8Array[] = [], collect = (u: Uint8Array) => { emitted.push(u); };
  doc.on("update", collect);
  try {
    const value = fn();
    return { value, delta: emitted.length === 0 ? null : emitted.length === 1 ? emitted[0]! : Y.mergeUpdates(emitted) };
  } finally { doc.off("update", collect); }
}

function initDelta(state: Uint8Array | null): Uint8Array | null {
  const scratch = new Y.Doc();
  try { if (state) Y.applyUpdate(scratch, state); return captureUpdates(scratch, () => initDoc(scratch, "server")).delta; }
  finally { scratch.destroy(); }
}

function verifyUpdate(rt: Runtime, ctx: Context, doc: Y.Doc, update: Uint8Array, conn?: Connection): string | undefined {
  if (ctx.identity.subdocGuid !== null) {
    const scratch = new Y.Doc();
    try { Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc)); Y.applyUpdate(scratch, update); } finally { scratch.destroy(); }
    return;
  }
  let reservedItem: string | undefined;
  const problem = updateProblem(doc, update, {
    allowMissingGeneratedItem: (id) => {
      if ((reservedItem !== undefined && reservedItem !== id) || !pendingJobItem(rt, ctx, id)) return false;
      reservedItem = id;
      return true;
    },
    resolveItem: (id) => rt.resolveItem(id, ctx.grant),
    onItemReadError: (cause) => { conn?.webSocket.close(1013, "Canvas item lookup unavailable"); throw new Error("canvas item lookup unavailable", { cause }); },
    mediaPathPrefix: rt.mode === "google" ? "/w/" + ctx.identity.workspaceId : "",
    subdocExists: (guid) => hasCanvasDocument(rt.identity, { ...ctx.identity, subdocGuid: guid }),
  });
  if (problem) fail("invalid canvas update: " + problem, 4400, UPDATE_REFUSED_REASON);
  return reservedItem;
}

const hasAutoFitGroup = (doc: Y.Doc) => [...doc.getMap("sections").values()].some((s) => s instanceof Y.Map && s.get("autoFitEnabled") === true);
/**
 * Whether an update may bring an auto-fit group: it writes true at an autoFitEnabled key (a group restored or made, or
 * auto-fit turned on). A canvas with no auto-fit group before the update can still have one after it, such as the only
 * group put back by an undo while a peer moved one of its members. Unsure counts as yes.
 */
function mayAddAutoFit(live: Y.Doc, update: Uint8Array): boolean {
  let structs: ReturnType<typeof Y.decodeUpdate>["structs"];
  try { structs = Y.decodeUpdate(update).structs; } catch { return true; }
  for (const s of structs) {
    if (!(s instanceof Y.Item) || !(s.content instanceof Y.ContentAny) || !s.content.arr.includes(true)) continue;
    let key = s.parentSub;
    if (key === null) {
      const ref = s.origin ?? s.rightOrigin, t = ref ? structAt(live, ref) : null;
      key = t instanceof Y.Item ? t.parentSub : null;
    }
    if (key === null || key === "autoFitEnabled") return true;
  }
  return false;
}
/**
 * Whether a group this update puts back (absent here before it) has the members, layers and parts it has now exactly as
 * they were when it was removed: nothing under them arrived after the step that removed it, and none of them was
 * removed since. Then its box is the one it had (a size set by hand included) and nothing is refit. False when the
 * history does not hold the group's removal (removed before the document loaded): then the box is refit if it misses.
 */
function putBackAsRemoved(live: Y.Doc, merged: Y.Doc, sid: string, history: CanvasHistory): boolean {
  if (live.getMap("sections").has(sid)) return false;
  const step = history.removedAt.get(`sections/${sid}`);
  if (step === undefined) return false;
  const ids = dependencyTree([merged], [sid]), involved = entriesOf(ids);
  for (const [client, structs] of live.store.clients) {
    const from = history.firstClockAfter(client, step);
    if (from === null) continue;
    for (let i = structIndex(structs as Struct[], from); i < structs.length; i++) {
      const s = structs[i]!, at = s instanceof Y.Item ? placeOf(live, s) : null;
      if (at && involved.has(entryOf(at))) return false;
    }
  }
  return !history.removals.some((r) => r.step > step && (ids.has(r.id) || r.chain.some((p) => ids.has(p))));
}
/**
 * The server's own write for a group that a peer's update leaves with a box that misses its members. Two peers that
 * change a group's members at once (an undo putting one back while another peer moves or adds one) each fit the group
 * to the members they saw, and Yjs keeps each box key from one of them, so the merged box can miss members. Only the
 * server sees the merge as it happens. The refit is made on a copy with the update applied, for the groups whose
 * members this update moved (a box changed by hand is kept), and passes the same gate as any update; it is stored
 * before the update is acknowledged and goes out to every connection after the update is applied. Null when no group
 * needs it or anything about it fails: the peer's update is never refused for it.
 */
function groupRefit(rt: Runtime, ctx: Context, live: Y.Doc, update: Uint8Array, history?: CanvasHistory): Uint8Array | null {
  if (ctx.observe === true || ctx.identity.subdocGuid !== null || (!hasAutoFitGroup(live) && !mayAddAutoFit(live, update))) return null;
  const merged = new Y.Doc(), work = new Y.Doc();
  try {
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(live));
    Y.applyUpdate(merged, update);
    if (hasPending(merged)) return null;
    // A group an exact restore puts back is the one the undo record holds: the restore passed exactWriteProblem, so
    // nothing it depends on changed since the state the restore was planned on, and the plan checked its members.
    const putBack = (sid: string) => (ctx.exact === EXACT_RESTORES && !live.getMap("sections").has(sid)) || (history !== undefined && putBackAsRemoved(live, merged, sid, history));
    const stale = staleGroupsAfterUpdate(live, merged).filter((sid) => !putBack(sid));
    if (!stale.length) return null;
    Y.applyUpdate(work, Y.encodeStateAsUpdate(merged));
    const { delta } = captureUpdates(work, () => refitStaleGroups(work, "server", stale));
    if (!delta) return null;
    append(rt, ctx, delta, verifyUpdate(rt, ctx, merged, delta));
    return delta;
  } catch { return null; }
  finally { merged.destroy(); work.destroy(); }
}

export function admitCanvas(
  identity: IdentityStore, mode: SyncMode, origin: string | undefined, origins: string[], port: number,
  documentName: string, token: string, requestHeaders: Headers, remote: RemoteOpen = readRemoteOpen(mode, process.env),
): Context {
  const doc = parseDocumentName(documentName), grant = checkSyncGrant(identity, token, mode);
  if (!doc || !grant || grant.workspaceId !== doc.workspaceId || grant.canvasId !== doc.canvasId || !hasCanvasDocument(identity, doc)) return denied();
  const host = requestHeaders.get("host"), pageOrigin = requestHeaders.get("origin");
  if (mode === "google") {
    if (grant.purpose === "browser") { if (host !== new URL(origin!).host || pageOrigin !== origin) return denied(); }
    else if (pageOrigin !== null || !["127.0.0.1", "localhost", "[::1]"].some((h) => host === h + ":" + port)) return denied();
  } else if (openPlaceProblem(remote, { headers: requestHeaders, allowedOrigins: origins },
      (remote.origin || remote.syncHost) && grant.purpose !== "browser" ? "internal-ws" : "browser-ws")) return denied();
  return { grant, identity: doc };
}

export async function startSyncServer(opts: SyncServerOptions): Promise<SyncServerHandle> {
  const mode = opts.mode ?? process.env.STASH_AUTH_MODE;
  if (mode !== "open" && mode !== "google") throw new Error("STASH_AUTH_MODE must be open or google");
  const remote = readRemoteOpen(mode, process.env), identity = opts.identity ?? getIdentityStore();
  requireCanvasPhase(identity);
  identity.db.exec("PRAGMA busy_timeout=200;");
  let origin: string | undefined;
  if (mode === "google") {
    let u: URL;
    try { u = new URL(opts.canonicalOrigin ?? process.env.STASH_PUBLIC_ORIGIN ?? ""); } catch { throw new Error("canonical HTTPS origin required"); }
    if (u.protocol !== "https:" || u.pathname !== "/" || u.username || u.password || u.search || u.hash) throw new Error("canonical HTTPS origin required");
    origin = u.origin;
  }
  if (opts.address && opts.address !== "127.0.0.1") throw new Error("sync must bind loopback");
  const db = openCanvasDb(opts.dbPath), origins = opts.allowedOrigins ?? allowedOrigins();
  const rt: Runtime = {
    identity, mode, db, gate: new DocumentGate(),
    resolveItem: opts.resolveItem ?? ((id, scope) => (new Store(scope, identity.db).getItem(id) ?? getLibrary().item(id)) as LayerSourceItem | null),
  };
  const docIdentities = new WeakMap<Document, DocumentIdentity>(), releases = new WeakMap<Connection, () => void>();
  const refits = new WeakMap<Connection, { update: Uint8Array; refit: Uint8Array }>(), bases = new WeakMap<Connection, Uint8Array>();
  const server: Server<Context> = new Server<Context>({
    port: opts.port, address: "127.0.0.1", quiet: true, stopOnSignals: false, debounce: 300, maxDebounce: 2000,
    websocketOptions: { maxPayload: MAX_MESSAGE_BYTES + 64 * 1024 },
    async onAuthenticate({ documentName, token, requestHeaders, requestParameters, connectionConfig }) {
      const vals = requestParameters.getAll(OBSERVE_PARAM), exact = requestParameters.getAll(EXACT_PARAM);
      const observe = vals.length === 0 ? false : vals.length === 1 && vals[0] === OBSERVE_VALUE ? true : denied();
      const exactWrites: ExactWrites | null = exact.length === 0 ? null
        : exact.length === 1 && (exact[0] === EXACT_REMOVALS || exact[0] === EXACT_RESTORES) && !observe ? exact[0] : denied();
      const admitted = admitCanvas(identity, mode, origin, origins, server.address.port, documentName, token, requestHeaders, remote);
      if (exactWrites) return { ...admitted, exact: exactWrites };
      if (!observe) return admitted;
      if (admitted.identity.subdocGuid !== null || initDelta(loadDocState(db, documentName))) return denied();
      connectionConfig.readOnly = true;
      return { ...admitted, observe: true };
    },
    async beforeHandleAwareness({ context, states, removedClients }) { if (context?.observe === true) { states.clear(); removedClients.clear(); } },
    async beforeHandleMessage({ update, documentName, connection, context }) {
      if (update.byteLength > MAX_MESSAGE_BYTES) fail("sync message too large", 1009, "Message Too Big");
      const release = await rt.gate.enter(documentName);
      try {
        checked(rt, context, documentName);
        if (!connection.document.hasConnection(connection)) return denied();
        if (context?.exact) noteExactBase(connection, update);
        releases.set(connection, release);
      } catch (e) { release(); throw e; }
    },
    async afterHandleMessage({ connection, document }) {
      try {
        const r = refits.get(connection);
        refits.delete(connection);
        // Stored already; applied (and so sent to every connection) only once the peer's own update is in the document.
        if (r && updateAlreadyApplied(asYDoc(document), r.update)) Y.applyUpdate(asYDoc(document), r.refit, { source: "local" });
      } finally { releases.get(connection)?.(); releases.delete(connection); }
    },
    async beforeSync({ type, payload, document, documentName, context, connection }) {
      const actor = checked(rt, context, documentName);
      if (!document.hasConnection(connection)) return denied();
      // An exact base counts for the next sync message that can carry an update, and only that one.
      const base = type === 1 || type === 2 ? bases.get(connection) ?? null : null;
      if (type === 1 || type === 2) bases.delete(connection);
      if ((type !== 1 && type !== 2) || updateAlreadyApplied(asYDoc(document), payload)) return;
      if (actor.observe === true) fail("observer connection is read only", 4403, "Canvas observer is read only");
      // A removal is checked in updates only: a reconnecting writer's step 2 carries its whole delete set, removals the
      // server holds included. A restore is checked in step 2 as well, since the undo peer sends it on a fresh connection.
      if (actor.exact === EXACT_REMOVALS && type === 2) {
        const stale = exactWriteProblem(asYDoc(document), payload, base, EXACT_REMOVALS, histories.get(asYDoc(document)));
        if (stale) fail("stale canvas removal: " + stale, EXACT_REFUSED_CODE, STALE_REMOVAL_REASON);
      }
      if (actor.exact === EXACT_RESTORES) {
        const stale = exactWriteProblem(asYDoc(document), payload, base, EXACT_RESTORES, histories.get(asYDoc(document)), { syncStep2: type === 1 });
        if (stale) fail("stale canvas restore: " + stale, EXACT_REFUSED_CODE, RESTORE_REFUSED_REASON);
      }
      append(rt, actor, payload, verifyUpdate(rt, actor, asYDoc(document), payload, connection));
      const refit = groupRefit(rt, actor, asYDoc(document), payload, histories.get(asYDoc(document)));
      if (refit) refits.set(connection, { update: payload, refit });
    },
    async onLoadDocument({ document, documentName, context }) {
      const actor = checked(rt, context, documentName);
      docIdentities.set(document, actor.identity);
      const state = loadDocState(db, documentName);
      if (state) Y.applyUpdate(asYDoc(document), state);
      if (actor.identity.subdocGuid === null) {
        const delta = initDelta(state);
        if (delta && !updateAlreadyApplied(asYDoc(document), delta)) {
          if (actor.observe === true) return denied();
          append(rt, actor, delta);
          Y.applyUpdate(asYDoc(document), delta);
        }
      }
      if (!histories.has(asYDoc(document))) histories.set(asYDoc(document), new CanvasHistory(asYDoc(document)));
    },
    async onStoreDocument({ document }) {
      const doc = docIdentities.get(document);
      if (!doc) return denied();
      const release = await rt.gate.enter(doc.name);
      try {
        const c = parseDocumentName(doc.name);
        if (!c || c.workspaceId !== doc.workspaceId || c.canvasId !== doc.canvasId || c.subdocGuid !== doc.subdocGuid || !hasCanvasDocument(rt.identity, doc)) return denied();
        const state = loadDocState(db, doc.name);
        if (state) compactDoc(db, doc, state);
      } finally { release(); }
    },
  });
  /** Keeps an exact writer's base (EXACT_BASE_PREFIX) for its next sync message; read here, in message order, under the gate. */
  function noteExactBase(connection: Connection, message: Uint8Array): void {
    try {
      const d = createDecoder(message);
      readVarString(d);
      if (readVarUint(d) !== MessageType.Stateless) return;
      const payload = readVarString(d);
      if (!payload.startsWith(EXACT_BASE_PREFIX)) return;
      const base = readExactBase(payload);
      if (base) bases.set(connection, base); else bases.delete(connection);
    } catch { /* not a message this server reads */ }
  }
  runtimes.set(server.hocuspocus, rt);
  try { await server.listen(); } catch (e) { db.close(); throw e; }
  let stopped = false;
  const closing = new WeakSet<Connection>();
  const sweep = setInterval(() => {
    for (const doc of server.hocuspocus.documents.values()) {
      for (const conn of doc.getConnections()) {
        if (closing.has(conn)) continue;
        try { checked(rt, conn.context, doc.name); } catch {
          closing.add(conn);
          void rt.gate.enter(doc.name).then((release) => {
            try { if (!stopped && doc.hasConnection(conn)) conn.close({ code: 4403, reason: "Canvas authority ended" }); }
            finally { release(); closing.delete(conn); }
          });
        }
      }
    }
  }, 1000);
  sweep.unref();
  return {
    port: server.address.port, hocuspocus: server.hocuspocus, db,
    async stop() { if (stopped) return; stopped = true; clearInterval(sweep); try { await server.destroy(); } finally { runtimes.delete(server.hocuspocus); db.close(); } },
  };
}

export async function withDoc<T>(hocus: Hocuspocus, name: string, grant: CheckedGrant, fn: (doc: Y.Doc) => T): Promise<T> {
  const rt = runtimes.get(hocus), identity = parseDocumentName(name);
  if (!rt || !identity) return denied();
  const ctx = checked(rt, { grant, identity }, name), conn = await hocus.openDirectConnection(name, ctx);
  const release = await rt.gate.enter(name), scratch = new Y.Doc();
  try {
    checked(rt, ctx, name);
    const live = asYDoc(conn.document);
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(live));
    const vec = Y.encodeStateVector(scratch), hadPending = hasPending(scratch);
    const { value, delta: captured } = captureUpdates(scratch, () => {
      const out = fn(scratch);
      if (out instanceof Promise) throw new Error("direct document callbacks must be synchronous");
      return out;
    });
    const delta = hadPending || hasPending(scratch) ? Y.encodeStateAsUpdate(scratch, vec) : captured;
    if (delta && delta.length > 2 && !updateAlreadyApplied(live, delta)) {
      append(rt, ctx, delta, verifyUpdate(rt, ctx, live, delta));
      await conn.transact((d) => Y.applyUpdate(asYDoc(d), delta));
    }
    return value;
  } finally { scratch.destroy(); release(); await conn.disconnect(); }
}
