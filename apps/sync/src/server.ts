import { Server, type Hocuspocus, type Connection, type Document } from "@hocuspocus/server";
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

/**
 * Why an update from a writer that asked for exact removals (EXACT_PARAM) removes a canvas entry this server no longer
 * holds as that writer saw it, or null. An entry of artboards or sections that the update deletes must still be live
 * here (a person did not remove it first). Under it, at any depth, every live value must be deleted whole by the same
 * update (nothing under it changed that the writer had not seen, such as a person's move or content appended to a
 * struct the writer holds). And nothing in artboards or sections that the update deletes may be deleted here already:
 * not under a removed entry (a person removed a checklist row, or a value of a nested map or list, first), and not in
 * the removal's other writes, which replace values the writer holds (a member's group, a surviving group's box) and
 * would otherwise overwrite a person's newer value. A map key is walked through its older values, because a person who
 * replaces or deletes a value leaves the writer's value one step left. A redundant or stale removal would still carry
 * the writer's clock, which is the evidence an undo record relies on; refusing it keeps the peer's edit and leaves the
 * writer's clock unseen. Updates that remove no entry are not checked. Checked for Update messages only: a sync step 2
 * carries the writer's whole delete set, old removals included, and the agent never lets an unconfirmed exact removal
 * leave that way.
 */
export function staleRemovalProblem(doc: Y.Doc, update: Uint8Array): string | null {
  let ds: ReturnType<typeof Y.decodeUpdate>["ds"];
  try { ds = Y.decodeUpdate(update).ds; } catch { return null; } // updateProblem refuses an update that does not decode
  if (ds.clients.size === 0) return null;
  const ranges = new Map([...ds.clients].map(([client, items]) => [client, [...items].sort((a, b) => a.clock - b.clock)]));
  // Merged structs can be longer than what the writer held, so a struct counts by every clock it spans.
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
  /** The first value under `item` the update deletes that is deleted here already, or, when `removed`, that it leaves live. */
  const changedUnder = (item: Y.Item, removed: boolean): string | null => {
    if (!(item.content instanceof Y.ContentType)) return null;
    const type = item.content.type;
    const visit = (child: Y.Item, at: string): string | null => {
      if (child.deleted) return touched(child) ? `${at} (already removed or replaced here)` : null;
      if (removed && !whole(child)) return at;
      const deeper = changedUnder(child, removed);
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
  const names = ["artboards", "sections"] as const;
  let removes = false;
  for (const name of names) {
    for (const [key, last] of doc.getMap(name)._map) {
      for (let item: Y.Item | null = last; item !== null; item = item.left instanceof Y.Item ? item.left : null) {
        if (!touched(item)) continue;
        if (item.deleted) return `${name}/${key} was already removed`;
        removes = true;
        const changed = changedUnder(item, true);
        if (changed) return `${name}/${key} changed at ${changed}`;
      }
    }
  }
  if (!removes) return null;
  for (const name of names) {
    for (const [key, last] of doc.getMap(name)._map) {
      if (last.deleted || touched(last)) continue;
      const changed = changedUnder(last, false);
      if (changed) return `${name}/${key} changed at ${changed}`;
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
 * The server's own write for a group that a peer's update leaves with a box that misses its members. Two peers that
 * change a group's members at once (an undo putting one back while another peer moves or adds one) each fit the group
 * to the members they saw, and Yjs keeps each box key from one of them, so the merged box can miss members. Only the
 * server sees the merge as it happens. The refit is made on a copy with the update applied, for the groups whose
 * members this update moved (a box changed by hand is kept), and passes the same gate as any update; it is stored
 * before the update is acknowledged and goes out to every connection after the update is applied. Null when no group
 * needs it or anything about it fails: the peer's update is never refused for it.
 */
function groupRefit(rt: Runtime, ctx: Context, live: Y.Doc, update: Uint8Array): Uint8Array | null {
  if (ctx.observe === true || ctx.identity.subdocGuid !== null || !hasAutoFitGroup(live)) return null;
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
  const refits = new WeakMap<Connection, { update: Uint8Array; refit: Uint8Array }>();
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
      if ((type !== 1 && type !== 2) || updateAlreadyApplied(asYDoc(document), payload)) return;
      if (actor.observe === true) fail("observer connection is read only", 4403, "Canvas observer is read only");
      if (type === 2 && actor.exactRemovals === true) {
        const stale = staleRemovalProblem(asYDoc(document), payload);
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
