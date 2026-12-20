import { MessageType, Server, type Hocuspocus, type Connection, type Document } from "@hocuspocus/server";
import { createDecoder, readVarString, readVarUint } from "lib0/decoding";
import * as Y from "yjs";
import {
  initDoc, refitStaleGroups, staleGroupsAfterUpdate, updateProblem, parseDocumentName, UPDATE_REFUSED_REASON, type DocumentIdentity, type LayerSourceItem,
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
 * A writer that sends `stash_exact=removals` (the agent's canvas peer) asks the server to refuse any update of its that
 * removes a canvas node or group which is no longer as the writer saw it: already removed by someone else, or holding
 * an edit the writer never received. The refusal closes the connection with STALE_REMOVAL_REASON and stores nothing.
 */
export const EXACT_PARAM = "stash_exact", EXACT_VALUE = "removals", STALE_REMOVAL_REASON = "Canvas removal refused";
/**
 * The evidence an exact writer gives for each update that removes canvas entries: a stateless message, sent right
 * before that update on the same connection, holding the state vector (base64) of the document the removal was made
 * on. The server keeps it for the connection's next sync message only. A removal without it is refused, and so is one
 * whose nodes, members or other writes changed in a way that state had not seen (a member a person added or locked).
 */
export const EXACT_BASE_PREFIX = "stash_exact_base:";
export const exactBaseMessage = (stateVector: Uint8Array): string => EXACT_BASE_PREFIX + Buffer.from(stateVector).toString("base64");
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** The state vector an exact base message carries, or null when the payload is not one or does not decode. */
export function readExactBase(payload: string): Uint8Array | null {
  if (!payload.startsWith(EXACT_BASE_PREFIX)) return null;
  const text = payload.slice(EXACT_BASE_PREFIX.length);
  if (!text || !BASE64.test(text)) return null;
  const sv = new Uint8Array(Buffer.from(text, "base64"));
  try { Y.decodeStateVector(sv); return sv; } catch { return null; }
}

export function allowedOrigins(env: string | undefined = process.env.STASH_SYNC_ORIGINS): string[] {
  const list = (env ?? "").split(",").map((s) => s.trim().replace(/\/+$/, "").toLowerCase()).filter(Boolean);
  return list.length ? list : DEFAULT_ALLOWED_ORIGINS;
}

type Context = { grant: CheckedGrant; identity: DocumentIdentity; observe?: true; exactRemovals?: true };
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
  return { grant: ctx.grant, identity: id, ...(ctx.observe === true ? { observe: true as const } : {}), ...(ctx.exactRemovals === true ? { exactRemovals: true as const } : {}) };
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
function inspectRemoval(doc: Y.Doc, update: Uint8Array): { problem: string | null; removed: string[]; written: Set<string> } | null {
  let decoded: ReturnType<typeof Y.decodeUpdate>;
  try { decoded = Y.decodeUpdate(update); } catch { return null; } // updateProblem refuses an update that does not decode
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
  return inspectRemoval(doc, update)?.problem ?? null;
}

/**
 * staleRemovalProblem, then the writer's own evidence: `base` is the state vector of the document the removal was made
 * on (EXACT_BASE_PREFIX), required for every update that removes an entry. Nothing this server holds beyond that state
 * may sit in an entry the removal involves: one it removes, one it writes, or one whose parent it removes (a member a
 * person put in a removed group, even inside its box, or locked, while the writer was behind). A deletion leaves no
 * clock, so a person's removal shows only through what the update deletes, which staleRemovalProblem checks.
 */
export function exactRemovalProblem(doc: Y.Doc, update: Uint8Array, base: Uint8Array | null): string | null {
  const found = inspectRemoval(doc, update);
  if (!found) return null;
  if (found.problem) return found.problem;
  if (!base) return "this removal came without the canvas state it was made on";
  const ids = new Set(found.removed.map((e) => e.slice(e.indexOf("/") + 1)));
  const involved = new Set([...found.removed, ...found.written]);
  for (const name of ["artboards", "sections"] as const)
    for (const [key, m] of doc.getMap(name)) if (m instanceof Y.Map && typeof m.get("parentId") === "string" && ids.has(m.get("parentId") as string)) involved.add(`${name}/${key}`);
  const seen = Y.decodeStateVector(base);
  for (const [client, structs] of doc.store.clients) {
    const clock = seen.get(client) ?? 0;
    for (let i = structs.length - 1; i >= 0; i--) {
      const s = structs[i]!;
      if (s.id.clock + s.length <= clock) break;
      if (!(s instanceof Y.Item) || s.deleted) continue;
      const at = placeOf(doc, s);
      if (at && involved.has(entryOf(at))) return `${entryOf(at)} has a change this removal did not see`;
    }
  }
  return null;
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
 * The server's own write for a group that a peer's update leaves with a box that misses its members. Two peers that
 * change a group's members at once (an undo putting one back while another peer moves or adds one) each fit the group
 * to the members they saw, and Yjs keeps each box key from one of them, so the merged box can miss members. Only the
 * server sees the merge as it happens. The refit is made on a copy with the update applied, for the groups whose
 * members this update moved (a box changed by hand is kept), and passes the same gate as any update; it is stored
 * before the update is acknowledged and goes out to every connection after the update is applied. Null when no group
 * needs it or anything about it fails: the peer's update is never refused for it.
 */
function groupRefit(rt: Runtime, ctx: Context, live: Y.Doc, update: Uint8Array): Uint8Array | null {
  if (ctx.observe === true || ctx.identity.subdocGuid !== null || (!hasAutoFitGroup(live) && !mayAddAutoFit(live, update))) return null;
  const merged = new Y.Doc(), work = new Y.Doc();
  try {
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(live));
    Y.applyUpdate(merged, update);
    if (hasPending(merged)) return null;
    const stale = staleGroupsAfterUpdate(live, merged);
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
      const exactRemovals = exact.length === 0 ? false : exact.length === 1 && exact[0] === EXACT_VALUE && !observe ? true : denied();
      const admitted = admitCanvas(identity, mode, origin, origins, server.address.port, documentName, token, requestHeaders, remote);
      if (exactRemovals) return { ...admitted, exactRemovals: true };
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
        if (context?.exactRemovals === true) noteExactBase(connection, update);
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
      if (type === 2 && actor.exactRemovals === true) {
        const stale = exactRemovalProblem(asYDoc(document), payload, base);
        if (stale) fail("stale canvas removal: " + stale, 4409, STALE_REMOVAL_REASON);
      }
      append(rt, actor, payload, verifyUpdate(rt, actor, asYDoc(document), payload, connection));
      const refit = groupRefit(rt, actor, asYDoc(document), payload);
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
