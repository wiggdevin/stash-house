import { MessageType, Server, type Hocuspocus, type Connection, type Document } from "@hocuspocus/server";
import { createDecoder, readVarString, readVarUint } from "lib0/decoding";
import * as Y from "yjs";
import {
  EXACT_BASE_PREFIX, EXACT_PARAM, EXACT_REFUSED_CODE, EXACT_REMOVALS, EXACT_RESTORES, RESTORE_REFUSED_REASON, STALE_REMOVAL_REASON,
  BOX_KEYS, exactConfirmedMessage, groupIsFit, initDoc, parentIndex, readExactBase, readRestoreBasis, refitGroups, RESTORE_BASIS_KEY, setGroupBox, updateProblem,
  itemUseView, parseDocumentName, UPDATE_REFUSED_REASON,
  type DocumentIdentity, type ExactWrites, type ItemUse, type LayerSourceItem,
} from "@stash/doc";
import { openPlaceProblem, readRemoteOpen, StashItemSchema, type RemoteOpen, type StoreScope } from "@stash/schema";
import { checkSyncGrant, recheckSyncGrant, getIdentityStore, getLibrary, hasCanvasDocument, keepItem, requireCanvasPhase, runInTransaction, Store, type IdentityStore, type CheckedGrant, type SyncMode } from "@stash/data";
import { appendUpdate, compactDoc, loadDocState, loadDocStateWithSeq, openCanvasDb, type CanvasDb } from "./store";

export interface SyncServerOptions {
  identity?: IdentityStore; mode?: SyncMode; canonicalOrigin?: string; port: number; dbPath: string;
  address?: string; allowedOrigins?: string[]; resolveItem?: (itemId: string, scope: StoreScope) => LayerSourceItem | null;
}
export interface SyncServerHandle { port: number; stop(): Promise<void>; hocuspocus: Hocuspocus; db: CanvasDb; }

export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/** How many items one store query reads (well under SQLite's bound on query parameters). */
const ITEM_BATCH = 500;
export const DEFAULT_ALLOWED_ORIGINS = ["http://127.0.0.1:5330", "http://localhost:5330"];
export const OBSERVE_PARAM = "stash_access", OBSERVE_VALUE = "observe";
/**
 * Exact writers (see @stash/doc exact-writes.ts). `stash_exact=removals` is the agent's canvas peer: each write of
 * its that removes a canvas node or group is checked against its base. `stash_exact=restores` is the undo route's
 * canvas peer: each write of its that writes a canvas node, group or member is checked against its base. Both are
 * checked in updates and in sync step 2, and both are told so (exactConfirmedMessage) before their sync step 2 reply.
 * A refusal stores nothing and closes the writer's document connection; the peer sees only the reason (with code 1000),
 * which is the contract. The names below stay for the tests and peers that import them from here.
 */
export {
  EXACT_BASE_PREFIX, EXACT_CONFIRMED_PREFIX, EXACT_PARAM, EXACT_REMOVALS, EXACT_RESTORES, RESTORE_REFUSED_REASON, STALE_REMOVAL_REASON,
  exactBaseMessage, exactConfirmedMessage, readExactBase, readExactConfirmed, snapshotBefore,
} from "@stash/doc";
export const EXACT_VALUE = EXACT_REMOVALS;

export function allowedOrigins(env: string | undefined = process.env.STASH_SYNC_ORIGINS): string[] {
  const list = (env ?? "").split(",").map((s) => s.trim().replace(/\/+$/, "").toLowerCase()).filter(Boolean);
  return list.length ? list : DEFAULT_ALLOWED_ORIGINS;
}

type Context = { grant: CheckedGrant; identity: DocumentIdentity; observe?: true; exact?: ExactWrites };
/**
 * One read of an item: `same` tells two reads of an item that did not change apart from others without parsing it (the
 * stored row's text, or the library's own object), and `item()` gives the item, parsed on first use.
 */
type ItemRead = { same: unknown; item: () => LayerSourceItem | null };
/**
 * `itemReader(scope)` reads items for one check, or for one re-read under the store lock, through one store handle: every
 * id it is given at once, in as few queries as it can (review of e44987f: 20,000 reads one by one held the lock past the
 * 200 ms the server waits for it).
 */
type Runtime = { identity: IdentityStore; mode: SyncMode; db: CanvasDb; gate: DocumentGate; itemReader: (scope: StoreScope) => (ids: readonly string[]) => Map<string, ItemRead> };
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
  // Named first: in a document that has not named its roots yet, naming one gives its values a new parent.
  const artboards = doc.getMap("artboards"), sections = doc.getMap("sections"), path: string[] = [];
  for (let it = item; ;) {
    const parent = it.parent;
    if (!(parent instanceof Y.AbstractType)) return null;
    const up = parent._item;
    if (up === null) {
      const name = parent === artboards ? "artboards" : parent === sections ? "sections" : null;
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
 * What an exact writer's base says it held: every clock below its state vector, and which of those it held deleted. Each
 * client's deletion ranges are sorted and merged once, so a lookup is a search by halves: an exact write can ask about
 * every node of a large canvas against a base with as many ranges (review of 268742e, warning B).
 */
export class ExactBase {
  private readonly deleted = new Map<number, { clock: number; len: number }[]>();
  constructor(readonly snapshot: Y.Snapshot) {
    for (const [client, ranges] of snapshot.ds.clients) {
      const merged: { clock: number; len: number }[] = [];
      for (const r of [...ranges].sort((a, b) => a.clock - b.clock)) {
        const last = merged[merged.length - 1];
        if (last && r.clock <= last.clock + last.len) last.len = Math.max(last.len, r.clock + r.len - last.clock);
        else if (r.len > 0) merged.push({ clock: r.clock, len: r.len });
      }
      this.deleted.set(client, merged);
    }
  }
  get sv(): Map<number, number> { return this.snapshot.sv; }
  knows(id: Y.ID): boolean { return id.clock < (this.snapshot.sv.get(id.client) ?? 0); }
  /** The parts of [from, to) of `client` that the writer did not hold deleted. */
  liveParts(client: number, from: number, to: number): { clock: number; len: number }[] {
    const out: { clock: number; len: number }[] = [], ranges = this.deleted.get(client) ?? [];
    let at = from, lo = 0, hi = ranges.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (ranges[mid]!.clock + ranges[mid]!.len <= at) lo = mid + 1; else hi = mid; }
    for (let i = lo; i < ranges.length; i++) {
      const r = ranges[i]!;
      if (r.clock >= to) break;
      if (r.clock > at) out.push({ clock: at, len: r.clock - at });
      at = Math.max(at, r.clock + r.len);
      if (at >= to) break;
    }
    if (at < to) out.push({ clock: at, len: to - at });
    return out;
  }
  /** The writer knew `id` and held it live: a removal of it here is one the writer had not received. */
  heldLive(id: Y.ID): boolean { return this.knows(id) && this.liveParts(id.client, id.clock, id.clock + 1).length === 1; }
}
/**
 * The update's deletions that are news to this document. A deletion of something live here, or of something the update
 * itself brings, always is. A deletion of something deleted here already is news only when its writer held it live: a
 * writer removing what someone else removed first. With a base, the base says which those are. Without one, an update
 * deletes only what its writer held live, so all of it counts. (A sync step 2 carries every deletion its writer ever saw,
 * so one that deletes anything deleted here needs a base: exactWriteProblem refuses it without one.)
 */
function normalized(doc: Y.Doc, decoded: Decoded, base: ExactBase | null): Decoded {
  const clients = new Map<number, { clock: number; len: number }[]>();
  for (const [client, ranges] of decoded.ds.clients) {
    const structs = structsOf(doc, client), last = structs[structs.length - 1], state = last ? last.id.clock + last.length : 0, kept: { clock: number; len: number }[] = [];
    for (const r of ranges) {
      const end = r.clock + r.len;
      for (let i = structIndex(structs, r.clock); i < structs.length && structs[i]!.id.clock < end; i++) {
        const st = structs[i]!, from = Math.max(r.clock, st.id.clock), to = Math.min(end, st.id.clock + st.length);
        if (st instanceof Y.Item && !st.deleted) kept.push({ clock: from, len: to - from });
        else if (base) kept.push(...base.liveParts(client, from, to));
        else kept.push({ clock: from, len: to - from });
      }
      if (end > state) kept.push({ clock: Math.max(r.clock, state), len: end - Math.max(r.clock, state) });
    }
    if (kept.length) clients.set(client, kept);
  }
  return { structs: decoded.structs, ds: { clients } };
}
/**
 * Whether the update depends on anything neither this document nor the update holds, which Yjs would keep pending and
 * store unchecked: a struct past a clock of its client (a gap), a value next to or inside one, or a deletion of one.
 */
function unresolved(doc: Y.Doc, decoded: Decoded): boolean {
  const have = stateOf(doc), byClient = new Map<number, Decoded["structs"]>();
  for (const s of decoded.structs) { const list = byClient.get(s.id.client); if (list) list.push(s); else byClient.set(s.id.client, [s]); }
  for (const [client, list] of byClient) {
    let at = have.get(client) ?? 0;
    for (const s of [...list].sort((a, b) => a.id.clock - b.id.clock)) {
      if (s.id.clock > at || (s instanceof Y.Skip && s.id.clock + s.length > at)) return true;
      if (!(s instanceof Y.Skip)) at = Math.max(at, s.id.clock + s.length);
    }
    have.set(client, at);
  }
  const holds = (id: Y.ID) => id.clock < (have.get(id.client) ?? 0);
  for (const s of decoded.structs)
    if (s instanceof Y.Item) for (const ref of [s.origin, s.rightOrigin, s.parent instanceof Y.ID ? s.parent : null]) if (ref && !holds(ref)) return true;
  for (const [client, ranges] of decoded.ds.clients) for (const r of ranges) if (r.clock + r.len > (have.get(client) ?? 0)) return true;
  return false;
}
/**
 * The canvas key the update sets without building on its latest value here (its struct's origin is not that value), and
 * whether that value is a live node, or null. Two peers that fill one key at once, such as two agents placing into one
 * stable slot, each write it as empty, and Yjs keeps the higher client id's node and hides the other one without any
 * deletion its writer made. The latest value counts when it is a removed node too: a writer that never saw a slot filled
 * and emptied again would fill it again (or, with the lower client id, have its write stored and hidden at once). A
 * restore or a placement made after the removal holds that removed node and builds on it. A value set at a used key is
 * encoded with its origin only, so the key is read through the origin.
 */
function shadowedEntry(doc: Y.Doc, decoded: Decoded): { entry: string; live: boolean } | null {
  for (const s of decoded.structs) {
    if (!(s instanceof Y.Item)) continue;
    let at: { name: RootName; key: string } | null = null;
    if (typeof s.parent === "string") { if ((s.parent === "artboards" || s.parent === "sections") && s.parentSub !== null) at = { name: s.parent, key: s.parentSub }; }
    else if (s.origin && s.parent === null) {
      const t = structAt(doc, s.origin), place = t instanceof Y.Item ? placeOf(doc, t) : null;
      if (place && place.path.length === 0) at = place;
    }
    const current = at ? doc.getMap(at.name)._map.get(at.key) : undefined;
    if (!at || !current) continue;
    const o = s.origin;
    if (!o || o.client !== current.id.client || o.clock < current.id.clock || o.clock >= current.id.clock + current.length)
      return { entry: `${at.name}/${at.key}`, live: !current.deleted };
  }
  return null;
}
/** Whether the update deletes anything deleted here already: in a sync step 2, only a base says whether that is news. */
function deletesRemoved(doc: Y.Doc, decoded: Decoded): boolean {
  for (const [client, ranges] of decoded.ds.clients) {
    const structs = structsOf(doc, client);
    for (const r of ranges)
      for (let i = structIndex(structs, r.clock); i < structs.length && structs[i]!.id.clock < r.clock + r.len; i++) {
        const st = structs[i]!;
        if (!(st instanceof Y.Item) || st.deleted) return true;
      }
  }
  return false;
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
 * A node or group removed from a loaded canvas: its entry, the parents it sat in then (its parent first), and the Yjs ids
 * of every `parentId` value it had (the one at the removal and the ones replaced before), so a node that left a group
 * and was removed after is still known to have sat there.
 */
interface Removal { entry: string; id: string; chain: string[]; parentIds: Y.ID[] }
const MAX_REMOVALS = 20_000, MAX_PARENT_CHANGES = 20_000;
/**
 * The nodes and groups removed from a canvas while this server held it loaded, by the Yjs id of the removed map, with
 * the parents each sat in. Yjs drops a removed map's values, so this is how the server knows that a removed node lay
 * under a node an exact write depends on. Kept in memory from load, at most MAX_REMOVALS (the oldest go first). A
 * removal it does not hold (made before the canvas loaded here) is taken as one the write depends on.
 *
 * It also keeps, by the Yjs id of the replaced value, the `parentId` a live node had before a peer changed it: where a
 * node sat before it left a group or a frame. Yjs drops a replaced value's content too. At most MAX_PARENT_CHANGES.
 */
export class CanvasHistory {
  private readonly removals = new Map<string, Removal>();
  private readonly parents = new Map<string, unknown>();
  constructor(doc: Y.Doc) {
    for (const name of ROOTS) doc.getMap(name); // named now, so a removed value's parent is the map rootName compares
    doc.on("afterTransaction", (tr: Y.Transaction) => this.note(doc, tr));
  }
  private note(doc: Y.Doc, tr: Y.Transaction): void {
    Y.iterateDeletedStructs(tr, tr.deleteSet, (s) => {
      if (s instanceof Y.Item && s.parentSub === "parentId" && s.content instanceof Y.ContentAny && s.parent instanceof Y.AbstractType) {
        const node = s.parent._item;
        // Kept for a node removed in this transaction too: its record names this value (Removal.parentIds).
        if (node && node.parentSub !== null && rootName(doc, node.parent)) {
          const values = s.content.arr;
          for (let i = 0; i < values.length; i++) this.parents.set(`${s.id.client}:${s.id.clock + i}`, values[i]);
          while (this.parents.size > MAX_PARENT_CHANGES) this.parents.delete(this.parents.keys().next().value!);
        }
        return;
      }
      if (!(s instanceof Y.Item) || s.parentSub === null || !(s.content instanceof Y.ContentType)) return;
      const name = rootName(doc, s.parent);
      if (!name) return;
      // Every parent up the chain, however deep; a cycle (which no op writes) ends it.
      const chain = new Set<string>();
      for (let p = rawValue(s.content.type, "parentId"); typeof p === "string" && p !== s.parentSub && !chain.has(p); p = rawParentOf(doc, p)) chain.add(p);
      const parentIds: Y.ID[] = [];
      for (let it: Y.Item | null = s.content.type._map.get("parentId") ?? null; it !== null; it = it.left instanceof Y.Item ? it.left : null)
        for (let clock = it.id.clock; clock < it.id.clock + it.length; clock++) parentIds.push(Y.createID(it.id.client, clock));
      this.removals.set(`${s.id.client}:${s.id.clock}`, { entry: `${name}/${s.parentSub}`, id: s.parentSub, chain: [...chain], parentIds });
      if (this.removals.size > MAX_REMOVALS) this.removals.delete(this.removals.keys().next().value!);
    });
  }
  removalOf(id: Y.ID): Removal | undefined { return this.removals.get(`${id.client}:${id.clock}`); }
  /** The `parentId` value the replaced value at `client:clock` held, or undefined when this history does not hold it. */
  parentBefore(client: number, clock: number): { was: unknown } | undefined {
    const key = `${client}:${clock}`;
    return this.parents.has(key) ? { was: this.parents.get(key) } : undefined;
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
 * The ids a write depends on: each seed, its parent and every ancestor up to its top (a group, or a node in none) at any
 * depth (a cycle, which no op writes, ends the walk), and everything under those tops: a group's members, their frame
 * layers and attached parts. A group's box is fitted to all of them, and an undo record keeps that box and the space each
 * member takes, so a change to any of them that the writer had not seen makes its write, or the record it leaves, wrong. Read on every document given (the live one, and
 * the one with the write applied, so a restored node's parent counts too).
 */
function dependencyTree(docs: Y.Doc[], seeds: Iterable<string>): Set<string> {
  const ids = new Set<string>(), tops = new Set<string>();
  for (const seed of seeds) {
    ids.add(seed);
    let at = seed;
    const chain = new Set([seed]);
    for (;;) {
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

/** A struct of the update set next to, or inside, a value deleted here: the deleted struct's id and where it was. */
function besideDeleted(doc: Y.Doc, decoded: Decoded): { id: Y.ID; where: string }[] {
  const out: { id: Y.ID; where: string }[] = [];
  for (const s of decoded.structs) {
    if (!(s instanceof Y.Item)) continue;
    for (const ref of [s.origin, s.rightOrigin, s.parent instanceof Y.ID ? s.parent : null]) {
      const t = ref ? structAt(doc, ref) : null;
      if (!ref || !t || (t instanceof Y.Item && !t.deleted)) continue;
      const at = t instanceof Y.Item ? placeOf(doc, t) : null;
      if (t instanceof Y.Item && !at) continue; // the document's meta: every op writes it, so it is never evidence
      out.push({ id: ref, where: at ? (at.path.length ? `${entryOf(at)} at ${at.path.join(".")}` : entryOf(at)) : "a value" });
    }
  }
  return out;
}

/**
 * Why a write from an exact writer (see EXACT_PARAM) was made on a canvas older than the one this server holds, or null.
 * `base` is the snapshot of the document the writer made it on, sent right before it (EXACT_BASE_PREFIX): its state
 * vector, and its deletions, since a deletion leaves no clock. The update's deletions are first narrowed to the ones
 * that are news here (normalized), so a sync step 2, which carries every deletion its writer saw, is checked like an
 * update. Before that, every exact write is checked whole:
 * - it may not depend on anything this canvas lacks (unresolved), and its base, if any, may not hold a clock or a
 *   deletion past what this canvas holds: a base is a state of this canvas from before the write;
 * - it may not set a canvas key without building on its latest value here, a live node or a removed one (shadowedEntry):
 *   of two writers that fill one key at once the first one stored keeps it, and a key a person emptied stays empty;
 * - a sync step 2 that deletes anything removed here already must come with a base, which alone says whether its writer
 *   saw that removal (its deletions are kept) or made its own after it.
 * Then:
 * - removals: an update that removes a node or group must pass staleRemovalProblem and come with a base.
 * - restores: an update that writes any node, group or member must come with a base, and no key it sets a node at may
 *   hold anything past the base, live or deleted (a peer put the node back and removed it again, or placed another).
 * Then, for both:
 * - nothing it writes next to or into may have been removed or replaced here while the writer held it live;
 * - nothing may have changed past the base in the nodes it depends on (dependencyTree of what it removes, sets and
 *   writes inside, with the ids each takes in both maps);
 * - none of those nodes, nor any node removed under them, that the writer held live may be removed here. The parents of
 *   a removed node come from `history`; a removal it does not hold counts, wherever it was;
 * - no live node may have left them since the base (leftSince): a member a peer took out of a group still counted in the
 *   box the writer fitted and in its record.
 */
export function exactWriteProblem(
  doc: Y.Doc, update: Uint8Array, snapshot: Y.Snapshot | null, kind: ExactWrites, history?: CanvasHistory, opts: { syncStep2?: boolean } = {},
): string | null {
  const what = kind === EXACT_RESTORES ? "restore" : "removal", whole = decode(update);
  if (!whole) return null;
  if (unresolved(doc, whole)) return `this ${what} depends on changes this canvas does not hold`;
  if (snapshot) {
    const state = stateOf(doc), past = (client: number, clock: number) => clock > (state.get(client) ?? 0);
    if ([...snapshot.sv].some(([c, clock]) => past(c, clock)) || [...snapshot.ds.clients].some(([c, rs]) => rs.some((r) => past(c, r.clock + r.len))))
      return `the state this ${what} was made on holds changes this canvas does not`;
  } else if (opts.syncStep2 && deletesRemoved(doc, whole)) return `this ${what} came without the canvas state it was made on`;
  const shadowed = shadowedEntry(doc, whole);
  if (shadowed) return shadowed.live ? `${shadowed.entry} holds a node this ${what} did not see` : `${shadowed.entry} was removed here after the state this ${what} was made on`;
  const base = snapshot ? new ExactBase(snapshot) : null, decoded = normalized(doc, whole, base);
  const removal = inspectRemoval(doc, decoded);
  if (removal?.problem) return removal.problem;
  const writes = kind === EXACT_RESTORES ? writesOf(doc, decoded) : null, beside = besideDeleted(doc, decoded);
  if (!removal && !(writes && writes.written.size) && !(kind === EXACT_RESTORES && beside.length)) return null;
  if (!base) return `this ${what} came without the canvas state it was made on`;
  for (const b of beside) if (base.heldLive(b.id)) return `${b.where} was removed or replaced here after the state this ${what} was made on`;
  const past = (s: { id: Y.ID; length: number }) => s.id.clock + s.length > (base.sv.get(s.id.client) ?? 0);
  for (const at of writes?.created ?? [])
    for (let it: Y.Item | null = doc.getMap(at.name)._map.get(at.key) ?? null; it !== null; it = it.left instanceof Y.Item ? it.left : null)
      if (past(it)) return `${entryOf(at)} was written here after the state this ${what} was made on`;
  const seeds = new Set([...(removal?.removed ?? []), ...(removal?.written ?? []), ...(writes?.written ?? [])].map(idOf));
  const merged = new Y.Doc();
  try {
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(doc));
    Y.applyUpdate(merged, update);
    const ids = dependencyTree(hasPending(merged) ? [doc] : [doc, merged], seeds), involved = entriesOf(ids);
    const left = leftSince(doc, base, ids, history);
    if (left) return `${left} after the state this ${what} was made on`;
    for (const [client, structs] of doc.store.clients) {
      const clock = base.sv.get(client) ?? 0;
      for (let i = structs.length - 1; i >= 0; i--) {
        const s = structs[i]!;
        if (s.id.clock + s.length <= clock) break;
        if (!(s instanceof Y.Item) || s.deleted) continue;
        const at = placeOf(doc, s);
        if (at && involved.has(entryOf(at))) return `${entryOf(at)} has a change this ${what} did not see`;
      }
    }
    for (const name of ROOTS)
      for (const [key, last] of doc.getMap(name)._map)
        for (let it: Y.Item | null = last; it !== null; it = it.left instanceof Y.Item ? it.left : null) {
          if (!it.deleted || !base.heldLive(it.id)) continue;
          const r = history?.removalOf(it.id);
          if (!r || ids.has(r.id) || r.chain.some((p) => ids.has(p)) || r.parentIds.some((p) => satIn(base, ids, history, p)))
            return `${name}/${key} was removed here after the state this ${what} was made on`;
        }
    return null;
  } finally { merged.destroy(); }
}
/**
 * A live node outside `ids` that sat in one of them when the base was taken and has left it since, as "<entry> left
 * <parent>" (or "<entry> changed its parent" when the history does not hold where it was), or null. The tree is read on
 * the canvas as it is now, so a member a peer took out of a group (its `parentId` replaced or deleted) is not in it, yet
 * the write was planned with it there: the box the writer fitted and the space its record keeps counted it. A `parentId`
 * value the base held live and that is replaced here shows that; the history says what it was. A replaced value the
 * history does not hold (the server restarted since) counts, wherever the node was.
 */
function leftSince(doc: Y.Doc, base: ExactBase, ids: Set<string>, history?: CanvasHistory): string | null {
  for (const name of ROOTS)
    for (const [key, entry] of doc.getMap(name)._map) {
      if (entry.deleted || ids.has(key) || !(entry.content instanceof Y.ContentType)) continue;
      for (let it: Y.Item | null = entry.content.type._map.get("parentId") ?? null; it !== null; it = it.left instanceof Y.Item ? it.left : null) {
        if (!it.deleted) continue;
        for (let clock = it.id.clock; clock < it.id.clock + it.length; clock++) {
          const id = Y.createID(it.id.client, clock);
          if (!satIn(base, ids, history, id)) continue;
          const was = history?.parentBefore(id.client, id.clock)?.was;
          return typeof was === "string" ? `${name}/${key} left ${was} here` : `${name}/${key} changed its parent here`;
        }
      }
    }
  return null;
}
/**
 * Whether the `parentId` value with Yjs id `id`, which the base held live, put its node in `ids`: its value names one of
 * them, or the history does not hold it (the server restarted since), which counts wherever the node was.
 */
function satIn(base: ExactBase, ids: Set<string>, history: CanvasHistory | undefined, id: Y.ID): boolean {
  if (!base.heldLive(id)) return false;
  const before = history?.parentBefore(id.client, id.clock);
  return !before || (typeof before.was === "string" && ids.has(before.was));
}
/** exactWriteProblem for the agent's removals, without the server's history of the document (unit tests). */
export function exactRemovalProblem(doc: Y.Doc, update: Uint8Array, base: Y.Snapshot | null, history?: CanvasHistory): string | null {
  return exactWriteProblem(doc, update, base, EXACT_REMOVALS, history);
}

function pendingJobItem(rt: Runtime, ctx: Context, itemId: string): boolean {
  const g = ctx.grant;
  return g.purpose === "job" && g.jobId !== null && !!rt.identity.db.prepare(
    "SELECT 1 FROM generation_jobs WHERE workspace_id=? AND requester_id=? AND canvas_id=? AND id=? AND item_id=? AND status IN ('initiated','in_progress')",
  ).get(g.workspaceId, g.userId, g.canvasId, g.jobId, itemId);
}

/**
 * Stores an update, under the store's write transaction. `reads` is what the update's check (verifyUpdate) read from the
 * store, outside this transaction: another writer, such as the undo route deleting an item it found on no saved canvas,
 * can change the store in between. So each of those reads is made again here, and an update whose binding no longer
 * reads the same is refused before anything is stored (review of #5 at e774078, blocker 2). Only the reads, not the
 * whole check, run here, so the write transaction stays as short as before. A writer that deletes an item checks the
 * saved canvases inside its own write transaction, so it either sees this update stored or is seen here.
 */
function append(rt: Runtime, ctx: Context, update: Uint8Array, reads?: StoreReads): void {
  if (ctx.observe === true) return denied();
  runInTransaction(rt.identity.db, () => {
    checked(rt, ctx, ctx.identity.name);
    const moved = reads ? readsMoved(rt, ctx, reads) : null;
    if (moved) fail("invalid canvas update: " + moved, 4400, UPDATE_REFUSED_REASON);
    if (reads?.reserved && !lookup(reads, () => pendingJobItem(rt, ctx, reads.reserved!))) return denied();
    appendUpdate(rt.db, ctx.identity, update);
  });
  if (reads) keepPlaced(rt, ctx, reads);
}
/**
 * A made picture that is not in the library yet (a draft, @stash/data drafts.ts) and is put on a canvas is in use, so it
 * is saved to the library. Every canvas write is stored by append, and `reads` holds each item the update newly binds,
 * so this is the one place for it: a person, any assistant tool, a connected agent. It runs once the update is stored,
 * in a transaction of its own: a store that cannot save the picture (a full disk) leaves it its Save button and never
 * holds up the canvas.
 */
function keepPlaced(rt: Runtime, ctx: Context, reads: StoreReads): void {
  for (const [id, { read }] of reads.items) {
    if (typeof read.same !== "string" || !read.same.includes('"draft":true')) continue;
    try { keepItem(new Store(ctx.grant, rt.identity.db), id); }
    catch (e) { console.warn("could not save a placed picture to the library", e instanceof Error ? e.message : e); }
  }
}
/**
 * What verifyUpdate read from the store: each item a binding names (an item node's, a layer's, a font), each subdocument,
 * the reserved item. An item is read once per check, and every binding that names it is checked against that read
 * (review of e44987f, blocker 3: a layer and an item node of the same item read it twice, and the store kept the second).
 * With it, what each binding read of it (itemUseView), so the re-read compares only that: a change to the item's
 * title does not refuse a placement.
 */
type StoreReads = {
  items: Map<string, { read: ItemRead; views: Map<string, { use: ItemUse; view: string }> }>;
  subdocs: Map<string, boolean>; reserved?: string; unreadable: (cause: unknown) => never;
};
/** A store lookup of a check or of its re-read: one that fails is answered as an item lookup that fails (1013). */
const lookup = <T>(reads: Pick<StoreReads, "unreadable">, read: () => T): T => { try { return read(); } catch (cause) { return reads.unreadable(cause); } };
/** The first of `reads` that the store no longer gives, as a refusal reason, or null. Every item in one read. */
function readsMoved(rt: Runtime, ctx: Context, reads: StoreReads): string | null {
  if (reads.items.size) {
    const now = lookup(reads, () => rt.itemReader(ctx.grant)([...reads.items.keys()]));
    for (const [id, { read, views }] of reads.items) {
      const again = now.get(id)!;
      if (Object.is(again.same, read.same)) continue;
      const item = lookup(reads, () => again.item());
      for (const { use, view } of views.values()) if (itemUseView(item, use) !== view) return `item ${id} was ${item ? "changed" : "removed"} while this update was checked`;
    }
  }
  for (const [guid, was] of reads.subdocs)
    if (lookup(reads, () => hasCanvasDocument(rt.identity, { ...ctx.identity, subdocGuid: guid })) !== was) return `subdocument ${guid} changed while this update was checked`;
  return null;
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

/** Checks an update with the canvas gate, and returns what the check read from the store, for append to read again. */
function verifyUpdate(rt: Runtime, ctx: Context, doc: Y.Doc, update: Uint8Array, conn?: Connection): StoreReads | undefined {
  if (ctx.identity.subdocGuid !== null) {
    const scratch = new Y.Doc();
    try { Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc)); Y.applyUpdate(scratch, update); } finally { scratch.destroy(); }
    return;
  }
  const unreadable = (cause: unknown): never => { conn?.webSocket.close(1013, "Canvas item lookup unavailable"); throw new Error("canvas item lookup unavailable", { cause }); };
  const reads: StoreReads = { items: new Map(), subdocs: new Map(), unreadable }, read = rt.itemReader(ctx.grant);
  const problem = updateProblem(doc, update, {
    allowMissingGeneratedItem: (id) => {
      if ((reads.reserved !== undefined && reads.reserved !== id) || !lookup(reads, () => pendingJobItem(rt, ctx, id))) return false;
      reads.reserved = id;
      return true;
    },
    resolveItem: (id, use) => {
      let r = reads.items.get(id);
      if (!r) { r = { read: read([id]).get(id)!, views: new Map() }; reads.items.set(id, r); }
      const item = r.read.item(), key = JSON.stringify(use ?? null);
      if (!r.views.has(key)) r.views.set(key, { use, view: itemUseView(item, use) });
      return item;
    },
    onItemReadError: unreadable,
    mediaPathPrefix: rt.mode === "google" ? "/w/" + ctx.identity.workspaceId : "",
    subdocExists: (guid) => { const there = lookup(reads, () => hasCanvasDocument(rt.identity, { ...ctx.identity, subdocGuid: guid })); reads.subdocs.set(guid, there); return there; },
  });
  if (problem) fail("invalid canvas update: " + problem, 4400, UPDATE_REFUSED_REASON);
  return reads;
}

const hasAutoFitGroup = (doc: Y.Doc) => [...doc.getMap("sections").values()].some((s) => s instanceof Y.Map && s.get("autoFitEnabled") === true);
/**
 * Whether an update may bring an auto-fit group: it writes true at an autoFitEnabled key (a group restored or made, or
 * auto-fit turned on). A canvas with no auto-fit group before the update can still have one after it, such as the only
 * group put back by an undo while a peer moved one of its members. Unsure counts as yes.
 */
function mayAddAutoFit(live: Y.Doc, decoded: Decoded): boolean {
  for (const s of decoded.structs) {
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
 * Whether an update may change which members a group has or the space one takes: it makes or puts back a canvas entry,
 * writes in a group or in anything under one, or writes a node's parentId or type. Moving a node in no group does not.
 * Unsure counts as yes. Read on the live document, before the update.
 */
function mayChangeGroup(live: Y.Doc, decoded: Decoded): boolean {
  const sections = live.getMap("sections");
  const inGroup = (id: string) => {
    for (let at: string | null = id, seen = new Set<string>(); at !== null && !seen.has(at); seen.add(at), at = parentOf(live, at)) if (sections.has(at)) return true;
    return false;
  };
  const matters = (at: Place) => at.name === "sections" || inGroup(at.key) || (at.path.length === 1 && (at.path[0] === "parentId" || at.path[0] === "type"));
  for (const [client, ranges] of decoded.ds.clients) {
    const structs = structsOf(live, client);
    for (const r of ranges)
      for (let i = structIndex(structs, r.clock); i < structs.length && structs[i]!.id.clock < r.clock + r.len; i++) {
        const s = structs[i]!, at = s instanceof Y.Item ? placeOf(live, s) : null;
        if (at && matters(at)) return true;
      }
  }
  for (const s of decoded.structs) {
    if (!(s instanceof Y.Item)) continue;
    if (typeof s.parent === "string") { if (s.parent === "artboards" || s.parent === "sections") return true; continue; }
    const ref = s.origin ?? s.rightOrigin ?? (s.parent instanceof Y.ID ? s.parent : null), t = ref ? structAt(live, ref) : null;
    if (ref && !(t instanceof Y.Item)) return true;
    const at = t instanceof Y.Item ? placeOf(live, t) : null;
    if (!at) continue;
    if (matters(at)) return true;
    // A value set straight in a node's map: its key is its own (parent given) or its origin's (the key's older value).
    const key = s.parentSub !== null && at.path.length === 0 ? s.parentSub : at.path.length === 1 && s.origin !== null ? (t as Y.Item).parentSub : null;
    if (key === "parentId" || key === "type") return true;
  }
  return false;
}

/** Per client, how many clocks a writer is known to have held (a state vector). */
type Clocks = Map<number, number>;
const raise = (into: Clocks, client: number, clock: number) => { if ((into.get(client) ?? 0) < clock) into.set(client, clock); };
const stateOf = (doc: Y.Doc): Clocks => {
  const out: Clocks = new Map();
  for (const [client, structs] of doc.store.clients) { const last = structs[structs.length - 1]; if (last) out.set(client, last.id.clock + last.length); }
  return out;
};
/**
 * The state a write names as the one it was made on (RESTORE_BASIS_KEY in the canvas meta, written by a restore and
 * before an Undo or Redo), each clock bounded by what this document holds, raised into `into`. It is the writer's claim:
 * a false one can only skip a refit, never refuse or change a write (exact-writes.ts). A value set at a used key is encoded with its origin
 * only, so the key is read through the origin, here or earlier in the same update.
 */
function declaredBasis(doc: Y.Doc, decoded: Decoded, into: Clocks): void {
  const state = stateOf(doc);
  for (const value of namedStates(doc, decoded)) for (const [c, clock] of readRestoreBasis(value) ?? []) raise(into, c, Math.min(clock, state.get(c) ?? 0));
}
/** The values an update sets at the canvas meta's RESTORE_BASIS_KEY: a restore, Undo or Redo made it (none for others). */
function namedStates(doc: Y.Doc, decoded: Decoded): unknown[] {
  const meta = doc.getMap("meta"), mine = new Map<string, Y.Item>(), out: unknown[] = [];
  for (const s of decoded.structs) if (s instanceof Y.Item) mine.set(`${s.id.client}:${s.id.clock}`, s);
  const keyOf = (s: Y.Item): string | null => {
    for (let it: Y.Item | null = s, hops = 0; it !== null && hops < 64; hops++) {
      if (typeof it.parent === "string") return it.parent === "meta" ? it.parentSub : null;
      if (it.parent instanceof Y.AbstractType) return it.parent === meta ? it.parentSub : null;
      const o: Y.ID | null = it.origin;
      if (!o) return null;
      const t = structAt(doc, o);
      it = t instanceof Y.Item ? t : mine.get(`${o.client}:${o.clock}`) ?? null;
    }
    return null;
  };
  for (const s of decoded.structs) if (s instanceof Y.Item && s.content instanceof Y.ContentAny && keyOf(s) === RESTORE_BASIS_KEY) out.push(...s.content.arr);
  return out;
}
/** declaredBasis of an update on its own (unit tests): the clocks it names as held, bounded by what `doc` holds. */
export function basisNamedBy(doc: Y.Doc, update: Uint8Array): Map<number, number> {
  const out: Clocks = new Map(), decoded = decode(update);
  if (decoded) declaredBasis(doc, decoded, out);
  return out;
}
/**
 * What an update shows its writer held: every struct it brings, deletes, or is written next to or inside, and with each
 * every earlier clock of its client (Yjs holds a client's structs in order).
 */
function shownBy(decoded: Decoded, into: Clocks = new Map()): Clocks {
  for (const s of decoded.structs) {
    raise(into, s.id.client, s.id.clock + s.length);
    if (s instanceof Y.Item) for (const ref of [s.origin, s.rightOrigin, s.parent instanceof Y.ID ? s.parent : null]) if (ref) raise(into, ref.client, ref.clock + 1);
  }
  for (const [client, ranges] of decoded.ds.clients) for (const r of ranges) raise(into, client, r.clock + r.len);
  return into;
}
/**
 * Raises `known` by what the structs it covers depend on, until nothing changes. Yjs integrates a struct only after its
 * origin, right origin and parent, and a client's structs only in order, so a writer that held a struct held all of
 * those; and every op writes the canvas meta next to the last meta value its writer held, so a write shows how far its
 * writer had followed every other peer's ops. Read on this document's structs; `walked` is how far each client's were
 * read for `known` already, so each is read once per connection.
 */
function closeKnown(doc: Y.Doc, known: Clocks, walked: Clocks): void {
  const queue = [...known.keys()];
  while (queue.length) {
    const client = queue.pop()!, structs = structsOf(doc, client), last = structs[structs.length - 1];
    const from = walked.get(client) ?? 0, to = Math.min(known.get(client) ?? 0, last ? last.id.clock + last.length : 0);
    if (to <= from) continue;
    walked.set(client, to);
    for (let i = structIndex(structs, from); i < structs.length && structs[i]!.id.clock < to; i++) {
      const st = structs[i]!;
      if (!(st instanceof Y.Item)) continue;
      const up = st.parent instanceof Y.AbstractType ? st.parent._item : null;
      for (const ref of [st.origin, st.rightOrigin, up ? up.id : null])
        if (ref && (known.get(ref.client) ?? 0) <= ref.clock) { known.set(ref.client, ref.clock + 1); queue.push(ref.client); }
    }
  }
}
/** The values of a node or group that decide which members a group has and the space each takes (group-bounds.ts). */
const GEOMETRY = new Set(["left", "top", "width", "height", "scaleX", "scaleY", "parentId", "type", "detachedFrom", "autoFitEnabled", "locked"]);
/** The values that decide which members a group has, or whether it is fit (not where a member is: BOX_KEYS). */
const MEMBERSHIP = new Set(["parentId", "type", "detachedFrom", "autoFitEnabled", "locked"]);
/**
 * The canvas entries of `doc` made, or given a GEOMETRY value, past `known`, each with what was: "" for the entry made,
 * else the keys. A change the writer had not seen, as far as the server knows. A value another write replaced counts
 * too: a write made at the same moment as the writer's own can lose to it in the merge and still be one it never saw.
 */
function unseenEntries(doc: Y.Doc, known: Clocks): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [client, structs] of doc.store.clients) {
    const clock = known.get(client) ?? 0;
    for (let i = structs.length - 1; i >= 0; i--) {
      const s = structs[i]!;
      if (s.id.clock + s.length <= clock) break;
      const at = s instanceof Y.Item ? placeOf(doc, s) : null;
      if (!at || !(at.path.length === 0 || (at.path.length === 1 && GEOMETRY.has(at.path[0]!)))) continue;
      const keys = out.get(entryOf(at)) ?? new Set<string>();
      keys.add(at.path[0] ?? "");
      out.set(entryOf(at), keys);
    }
  }
  return out;
}
/** What an update writes on a canvas, read from its own structs against the canvas before it, by entry ("artboards/<id>"). */
interface Writes {
  /** The BOX_KEYS values it sets in entries the canvas holds, by entry and key: the last one it sets. */
  box: Map<string, Map<string, unknown>>;
  /** Entries whose MEMBERSHIP values it sets, or that it deletes. */
  members: Set<string>;
  /** Entries it makes, or makes again (a map set at a top-level key). */
  made: Set<string>;
  /** Whether a box value it sets lands next to one it had not seen (a value of the same key written at the same time). */
  concurrent: boolean;
}
function canvasWrites(live: Y.Doc, decoded: Decoded): Writes {
  const w: Writes = { box: new Map(), members: new Set(), made: new Set(), concurrent: false };
  const mine = new Map<string, Y.Item>();
  for (const s of decoded.structs) if (s instanceof Y.Item) mine.set(`${s.id.client}:${s.id.clock}`, s);
  const itemOf = (id: Y.ID): { item: Y.Item; live: boolean } | null => {
    const t = structAt(live, id);
    if (t instanceof Y.Item) return { item: t, live: true };
    const m = mine.get(`${id.client}:${id.clock}`);
    return m ? { item: m, live: false } : null;
  };
  // Where a struct of the update is set: the entry and the key in it ("" for the entry itself), with the map it is set in
  // and the canvas's value it is set next to (null at a key the canvas has no value for); null for anything else.
  type Where = { entry: string; key: string; map: Y.AbstractType<unknown> | null; next: Y.Item | null };
  const locate = (s: Y.Item): Where | null => {
    for (let it: Y.Item = s, hops = 0; hops < 64; hops++) {
      if (typeof it.parent === "string") return (it.parent === "artboards" || it.parent === "sections") && it.parentSub !== null ? { entry: `${it.parent}/${it.parentSub}`, key: "", map: null, next: null } : null;
      if (it.parent instanceof Y.ID) {
        const p = itemOf(it.parent);
        if (!p?.live || it.parentSub === null || !(p.item.content instanceof Y.ContentType)) return null; // inside a map the update makes: part of that entry
        const at = placeOf(live, p.item);
        return at && at.path.length === 0 ? { entry: entryOf(at), key: it.parentSub, map: p.item.content.type, next: null } : null;
      }
      const ref = it.origin ?? it.rightOrigin, t = ref ? itemOf(ref) : null;
      if (!t) return null;
      if (!t.live) { it = t.item; continue; }
      const at = placeOf(live, t.item), map = t.item.parent instanceof Y.AbstractType ? t.item.parent : null;
      if (!at) return null;
      if (at.path.length === 0) return { entry: entryOf(at), key: "", map, next: t.item };
      return at.path.length === 1 ? { entry: entryOf(at), key: at.path[0]!, map, next: t.item } : null;
    }
    return null;
  };
  for (const s of decoded.structs) {
    if (!(s instanceof Y.Item)) continue;
    const where = locate(s);
    if (!where) continue;
    if (where.key === "") { w.made.add(where.entry); continue; }
    if (MEMBERSHIP.has(where.key)) w.members.add(where.entry);
    if (!BOX_KEYS.has(where.key) || !(s.content instanceof Y.ContentAny)) continue;
    const values = w.box.get(where.entry) ?? new Map<string, unknown>();
    values.set(where.key, s.content.arr[s.content.arr.length - 1]);
    w.box.set(where.entry, values);
    // Yjs keeps it unless the canvas shows another value at the key than the one it was set next to: that value was set
    // at the same time, and can win the merge.
    if ((where.map?._map.get(where.key) ?? null) !== where.next) w.concurrent = true;
  }
  for (const [client, ranges] of decoded.ds.clients) {
    const structs = structsOf(live, client);
    for (const r of ranges)
      for (let i = structIndex(structs, r.clock); i < structs.length && structs[i]!.id.clock < r.clock + r.len; i++) {
        const st = structs[i]!, at = st instanceof Y.Item ? placeOf(live, st) : null;
        if (at && at.path.length === 0) w.members.add(entryOf(at));
      }
  }
  return w;
}
/** The groups above node or group `id` in any of `docs`: itself for a group, else the group its parent chain ends in. */
function groupsAbove(docs: Y.Doc[], id: string): string[] {
  const out: string[] = [];
  for (const d of docs) {
    for (let at: string | null = id, seen = new Set<string>(); at !== null && !seen.has(at); seen.add(at), at = parentOf(d, at))
      if (d.getMap("sections").has(at)) { if (!out.includes(at)) out.push(at); break; }
  }
  return out;
}
/**
 * The groups that nodes the update writes sat in for its writer, where their parent changed since, unseen by the writer
 * (another person took a member out of a group, or moved it to another): the box the update writes for such a group is
 * a fit of members the server no longer holds there, never a size set by hand. The parent the writer held is the newest
 * `parentId` value it knew, read from the server's history (Yjs drops a replaced value). Where the history does not hold
 * it (the server restarted since), every group whose box the update writes is taken as one.
 */
function formerGroups(live: Y.Doc, merged: Y.Doc, w: Writes, unseen: Map<string, Set<string>>, known: Clocks): Set<string> {
  const out = new Set<string>(), history = histories.get(live), artboards = live.getMap("artboards");
  for (const e of new Set([...w.box.keys(), ...w.members])) {
    if (!e.startsWith("artboards/") || !unseen.get(e)?.has("parentId")) continue;
    const node = artboards.get(idOf(e));
    let it: Y.Item | null = node instanceof Y.Map ? node._map.get("parentId") ?? null : null;
    while (it !== null && it.id.clock + it.length > (known.get(it.id.client) ?? 0)) it = it.left instanceof Y.Item ? it.left : null;
    if (!it) continue; // the writer held no parent for it: it was made since
    const last = it.id.clock + it.length - 1;
    const held = !it.deleted && it.content instanceof Y.ContentAny ? { was: it.content.arr[it.content.arr.length - 1] } : history?.parentBefore(it.id.client, last);
    if (!held) { for (const k of w.box.keys()) if (k.startsWith("sections/")) out.add(idOf(k)); continue; }
    if (typeof held.was === "string") for (const g of groupsAbove([merged, live], held.was)) out.add(g);
  }
  return out;
}
/**
 * The server's own write for a group whose merged box is not the box packages/doc's operations give the same edits
 * one after another on a single client (review of e44987f: one reference for every case). On a single client every move
 * or resize of a member, and every Undo or Redo that moves one (createUndoManager), fits the group exactly; a size set by
 * hand stays until the next of those; a change of members alone (setParent, an Undo of an add) writes no box. Two people
 * each fit the group to the members they saw, and Yjs keeps each box key from one of them, so the merged box can be
 * neither. For an auto-fit, unlocked group of the merged canvas that is not exactly fit, the update refits it when:
 * - it moves or resizes a member and writes no box for the group: on one client that move fits the group (an older
 *   page's Undo, which writes no box, included); or
 * - it writes the group's box and changes or moves its members (a fit) while the group holds a change the writer had
 *   not seen (`known`, see beforeSync): the unseen edit came first, and the writer's own edit, a fit, comes after it.
 * An update that writes the group's box and nothing of its members is a size set by hand (or an Undo or Redo of one):
 * where the group holds an unseen change, it comes after that change, so its values are written again wherever Yjs kept
 * the other writer's value at the same key (setGroupBox); the group is not refit. An Undo or Redo of one keeps instead the
 * value another person wrote since at a key, as Yjs's undo does on one client. When a node the update writes sat in this
 * group for the writer and left it unseen (formerGroups), the box is taken as a fit (the second rule above).
 * Otherwise the box the merge keeps is the one the sequence gives (a size set by hand and seen, or kept over a change
 * of members alone). The write is made on a copy with the update applied, passes the same gate as any update, is stored
 * before the update is acknowledged and goes out to every connection after it. Null when no group needs it or anything
 * about it fails: the peer's update is never refused for it. The copy is made only when the update moves a member of a
 * group off an exact fit without its box, or writes a box while the canvas holds a change the writer had not seen.
 */
function groupRefit(rt: Runtime, ctx: Context, live: Y.Doc, update: Uint8Array, decoded: Decoded, knownOf: () => Clocks): Uint8Array | null {
  if (ctx.observe === true || ctx.identity.subdocGuid !== null) return null;
  if ((!hasAutoFitGroup(live) && !mayAddAutoFit(live, decoded)) || !mayChangeGroup(live, decoded)) return null;
  const w = canvasWrites(live, decoded), liveIndex = parentIndex(live);
  const autoFit = (d: Y.Doc, sid: string) => { const g = d.getMap("sections").get(sid); return g instanceof Y.Map && g.get("autoFitEnabled") === true && g.get("locked") !== true; };
  // The first case, read on the canvas with the update's own values in place: a move inside the fit writes no box and
  // leaves the group fit, so a drag inside a group makes no copy.
  const moves = [...w.box.keys()].filter((e) => e.startsWith("artboards/") && !w.made.has(e));
  let moved = moves.length > 0 && (w.concurrent || w.members.size > 0 || [...w.made].some((e) => e.startsWith("artboards/")));
  if (moves.length && !moved) {
    const over = new Map([...w.box].map(([e, v]) => [idOf(e), v] as const));
    moved = moves.some((e) => groupsAbove([live], idOf(e)).some((g) => autoFit(live, g) && !w.box.has(`sections/${g}`) && !groupIsFit(live, g, liveIndex, over)));
  }
  const boxed = [...w.box.keys(), ...w.made].some((e) => e.startsWith("sections/"));
  let unseen: Map<string, Set<string>> | null = null, known: Clocks | null = null;
  const knownNow = () => (known ??= knownOf()), unseenNow = () => (unseen ??= unseenEntries(live, knownNow()));
  if (!moved && (!boxed || unseenNow().size === 0)) return null;
  const merged = new Y.Doc(), work = new Y.Doc();
  try {
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(live));
    Y.applyUpdate(merged, update);
    if (hasPending(merged)) return null;
    // What the update does to each group it touches: its box (or the group made), a member moved or resized, its members.
    const touched = new Map<string, { box: boolean; geom: boolean; members: boolean }>();
    for (const e of new Set([...w.box.keys(), ...w.members, ...w.made])) {
      const own = e.startsWith("sections/");
      for (const g of groupsAbove([merged, live], idOf(e))) {
        const t = touched.get(g) ?? { box: false, geom: false, members: false };
        if (own && g === idOf(e)) { t.box ||= w.box.has(e) || w.made.has(e); t.members ||= w.members.has(e); }
        else { t.geom ||= w.box.has(e) && !w.made.has(e); t.members ||= w.members.has(e) || w.made.has(e) || w.box.has(e); }
        touched.set(g, t);
      }
    }
    const mergedIndex = parentIndex(merged);
    let heldBack: Set<string> | null = null;
    const unseenGroups = () => {
      if (heldBack) return heldBack;
      heldBack = new Set<string>();
      for (const e of unseenNow().keys()) for (const g of groupsAbove([merged, live], idOf(e))) heldBack.add(g);
      return heldBack;
    };
    const regrouped = formerGroups(live, merged, w, unseenNow(), knownNow());
    const stale = [...touched].filter(([g, t]) => autoFit(merged, g) && !groupIsFit(merged, g, mergedIndex)
      && ((t.geom && !t.box) || (t.box && (t.members || regrouped.has(g)) && unseenGroups().has(g)))).map(([g]) => g);
    // A size set by hand (or its Undo or Redo): the update writes the group's box and nothing of its members. It comes
    // after the unseen edit, so its values stand where Yjs kept the other writer's (a fit made at the same time). An Undo
    // or Redo (it names the state it was made on) is the exception at a key another person wrote since: on one client
    // Yjs's undo leaves that value, so the other person's value stands there.
    const mergedSections = merged.getMap("sections"), liveSections = live.getMap("sections"), stepped = namedStates(live, decoded).length > 0;
    const boxOf = (g: string): Map<string, unknown> => {
      const out = new Map(w.box.get(`sections/${g}`) ?? []), was = liveSections.get(g);
      if (stepped && was instanceof Y.Map)
        for (const k of out.keys()) {
          const it = was._map.get(k);
          if (it && !it.deleted && it.content instanceof Y.ContentAny && it.id.clock >= (knownNow().get(it.id.client) ?? 0)) out.set(k, it.content.arr[it.content.arr.length - 1]);
        }
      return out;
    };
    const handSized = [...touched].filter(([g, t]) => t.box && !t.members && !t.geom && !regrouped.has(g) && autoFit(merged, g) && unseenGroups().has(g)
      && [...boxOf(g)].some(([k, v]) => (mergedSections.get(g) as Y.Map<unknown>).get(k) !== v)).map(([g]) => g);
    if (!stale.length && !handSized.length) return null;
    Y.applyUpdate(work, Y.encodeStateAsUpdate(merged));
    const { delta } = captureUpdates(work, () => { for (const g of handSized) setGroupBox(work, "server", g, boxOf(g)); refitGroups(work, "server", stale); });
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
    itemReader: (scope) => {
      const resolve = opts.resolveItem;
      if (resolve) return (ids) => new Map(ids.map((id) => { const item = resolve(id, scope); return [id, { same: JSON.stringify(item ?? null), item: () => item }] as const; }));
      // One Store for every read of a check: its constructor checks the store, which costs more than the read itself. The
      // rows come ITEM_BATCH at a time, as the stored text; an item is parsed (as Store.getItem does) only when asked for.
      let store: Store | undefined;
      return (ids) => {
        const out = new Map<string, ItemRead>(), s = (store ??= new Store(scope, identity.db));
        for (let i = 0; i < ids.length; i += ITEM_BATCH) {
          const chunk = ids.slice(i, i + ITEM_BATCH);
          for (const r of s.prepare(`SELECT id, json FROM items WHERE workspace_id = :workspace AND id IN (${chunk.map(() => "?").join(",")})`).all(...chunk) as { id: string; json: string }[]) {
            let parsed: LayerSourceItem | undefined;
            out.set(r.id, { same: r.json, item: () => (parsed ??= StashItemSchema.parse(JSON.parse(r.json)) as LayerSourceItem) });
          }
        }
        for (const id of ids) if (!out.has(id)) { const lib = getLibrary().item(id) as LayerSourceItem | null; out.set(id, { same: lib ?? "missing", item: () => lib }); }
        return out;
      };
    },
  };
  const docIdentities = new WeakMap<Document, DocumentIdentity>(), releases = new WeakMap<Connection, () => void>();
  const refits = new WeakMap<Connection, { update: Uint8Array; refit: Uint8Array }>(), bases = new WeakMap<Connection, Y.Snapshot>();
  /**
   * Per connection, what its peer is known to have held (`had`): the state vector of its sync step 1, the states its
   * restores name (declaredBasis) and what its writes show and depend on (closeKnown), with how far `had` was read for
   * that (`walked`).
   */
  const peers = new WeakMap<Connection, { had: Clocks; walked: Clocks }>();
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
      const actor = checked(rt, context, documentName), doc = asYDoc(document);
      if (!document.hasConnection(connection)) return denied();
      if (type === 0) {
        // Sync step 1. An exact writer is told that its writes are checked before the sync step 2 reply that makes its
        // provider synced, so a peer that sees synced without it knows this server does not check them.
        if (actor.exact) connection.sendStateless(exactConfirmedMessage(actor.exact));
        const peer = peers.get(connection) ?? { had: new Map(), walked: new Map() };
        // A document holds what its structs depend on, so its state vector needs no walk.
        try { for (const [c, clock] of Y.decodeStateVector(payload)) { raise(peer.had, c, clock); raise(peer.walked, c, clock); } } catch { /* updateProblem refuses what it carries */ }
        peers.set(connection, peer);
        return;
      }
      // An exact base counts for the next sync message that can carry an update, and only that one.
      const base = type === 1 || type === 2 ? bases.get(connection) ?? null : null;
      if (type === 1 || type === 2) bases.delete(connection);
      if ((type !== 1 && type !== 2) || updateAlreadyApplied(doc, payload)) return;
      if (actor.observe === true) fail("observer connection is read only", 4403, "Canvas observer is read only");
      // Checked in updates and in sync step 2 alike: a writer that reconnects sends its unsent writes in step 2, and its
      // deletions there are narrowed to the ones that are news here (normalized).
      if (actor.exact) {
        const stale = exactWriteProblem(doc, payload, base, actor.exact, histories.get(doc), { syncStep2: type === 1 });
        if (stale && actor.exact === EXACT_RESTORES) fail("stale canvas restore: " + stale, EXACT_REFUSED_CODE, RESTORE_REFUSED_REASON);
        if (stale) fail("stale canvas removal: " + stale, EXACT_REFUSED_CODE, STALE_REMOVAL_REASON);
      }
      append(rt, actor, payload, verifyUpdate(rt, actor, doc, payload, connection));
      const decoded = decode(payload);
      if (!decoded) return;
      // What the writer held when it wrote this: its sync step 1, what its messages showed, the state a restore, Undo or
      // Redo names (declaredBasis, held for every later message of the connection), this write and its base, each with
      // everything it depends on. Not what the server sent it: a write can be made before that arrives.
      const peer = peers.get(connection) ?? { had: new Map(), walked: new Map() };
      shownBy(decoded, peer.had);
      // A named state is the writer's claim (exact-writes.ts); a validated exact base, where this message has one, is read instead.
      if (!base) declaredBasis(doc, decoded, peer.had);
      peers.set(connection, peer);
      const refit = groupRefit(rt, actor, doc, payload, decoded, () => {
        closeKnown(doc, peer.had, peer.walked);
        const known: Clocks = new Map(peer.had);
        if (base) { for (const [c, clock] of base.sv) raise(known, c, clock); closeKnown(doc, known, new Map(peer.walked)); }
        return known;
      });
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
        if (!c || c.workspaceId !== doc.workspaceId || c.canvasId !== doc.canvasId || c.subdocGuid !== doc.subdocGuid) return denied();
        if (!hasCanvasDocument(rt.identity, doc)) return;
        const loaded = loadDocStateWithSeq(db, doc.name);
        if (loaded) compactDoc(db, doc, loaded.state, loaded.maxSeq);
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
