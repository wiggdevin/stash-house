/**
 * Hocuspocus sync server (owner: builder C). Runs as its own process, never inside Next.
 * Persists each workspace-scoped canvas doc as Yjs updates in SQLite (node:sqlite) at canvasDbPath().
 * Port of morphic-studio-clone/server/src/sync.ts without the generation watcher.
 */
import { Server, type Hocuspocus, type Connection, type Document } from "@hocuspocus/server";
import * as Y from "yjs";
import { initDoc, updateProblem, parseDocumentName, UPDATE_REFUSED_REASON, type DocumentIdentity, type LayerSourceItem } from "@stash/doc";
import { allowedWsOrigin, loopbackHostHeader, openPlaceProblem, readRemoteOpen, type RemoteOpen, type StoreScope } from "@stash/schema";
import { checkSyncGrant, recheckSyncGrant, getIdentityStore, hasCanvasDocument, requireCanvasPhase, runInTransaction, type IdentityStore, type CheckedGrant, type SyncMode } from "@stash/data";
import { resolveItem as defaultResolveItem } from "./items";
import { appendUpdate, compactDoc, loadDocState, openCanvasDb, type CanvasDb } from "./store";

export interface SyncServerOptions {
  identity?: IdentityStore;
  mode?: SyncMode;
  canonicalOrigin?: string;
  port: number;
  dbPath: string;
  /** Bind address. Loopback by default. */
  address?: string;
  /** Page origins allowed to open a socket; defaults to allowedOrigins() (STASH_SYNC_ORIGINS). */
  allowedOrigins?: string[];
  /** Finds the item behind a layer so the gate can check the layer's media against it. Defaults to the library and user store. */
  resolveItem?: (itemId: string, scope: StoreScope) => LayerSourceItem | null;
}

export interface SyncServerHandle {
  port: number;
  stop(): Promise<void>;
  /** The live Hocuspocus instance (server-side peers use withDoc). */
  hocuspocus: Hocuspocus;
  db: CanvasDb;
}

/** Largest single sync message a peer may send. Canvas docs hold refs, not media, so this is generous. */
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

/** Pages that may open a socket when STASH_SYNC_ORIGINS is unset: the web app on its default port. */
export const DEFAULT_ALLOWED_ORIGINS = ["http://127.0.0.1:5330", "http://localhost:5330"];

/** The page origins allowed to open a socket: STASH_SYNC_ORIGINS (comma separated), else the defaults. */
export function allowedOrigins(env: string | undefined = process.env.STASH_SYNC_ORIGINS): string[] {
  const list = (env ?? "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, "").toLowerCase())
    .filter(Boolean);
  return list.length ? list : DEFAULT_ALLOWED_ORIGINS;
}

/**
 * Only the web app's own page may open a socket (audit 2026-12-08: any localhost port used to pass, so any local
 * dev server or a page on another port could write to every canvas). Browsers always send Origin on a WebSocket
 * handshake, so a missing Origin means a non-browser local peer (tests, the web server's agent peer) and passes.
 */
export function originAllowed(origin: string | null | undefined, allowed: string[] = allowedOrigins()): boolean {
  return allowedWsOrigin(origin,allowed);
}

/** The Host header must name a loopback host (blocks DNS-rebinding pages). A missing Host passes (non-HTTP peers). */
export function hostAllowed(host: string | null | undefined): boolean {
  return host === "" || loopbackHostHeader(host);
}

/** `observe` marks a read-only observer connection (Slice A, 2026-12-12): never appends, never sets presence. */
type Context = { grant: CheckedGrant; identity: DocumentIdentity; observe?: true };

/** The one request parameter that asks for an observer connection, and its one accepted value. */
export const OBSERVE_PARAM = "stash_access";
export const OBSERVE_VALUE = "observe";
type Runtime = {
  identity: IdentityStore;
  mode: SyncMode;
  db: CanvasDb;
  gate: DocumentGate;
  resolveItem: (id: string, scope: StoreScope) => LayerSourceItem | null;
};
const runtimes = new WeakMap<Hocuspocus,Runtime>();

/** Serializes validation, durable append and application across logical connections, including direct writes. */
class DocumentGate {
  private tails = new Map<string,Promise<void>>();
  async enter(name: string): Promise<()=>void> {
    const prior = this.tails.get(name) ?? Promise.resolve();
    let finish!: ()=>void;
    const tail = new Promise<void>(resolve=>{finish=resolve;});
    this.tails.set(name,tail);
    await prior;
    return ()=>{
      finish();
      if (this.tails.get(name)===tail) this.tails.delete(name);
    };
  }
}
function denied(): never { throw new Error("canvas authority refused"); }
function checked(runtime: Runtime, context: Context | undefined, name: string): Context {
  const parsed = parseDocumentName(name);
  if (!context || !parsed || context.identity.name!==parsed.name ||
      context.grant.workspaceId!==parsed.workspaceId || context.grant.canvasId!==parsed.canvasId ||
      !recheckSyncGrant(runtime.identity,context.grant,runtime.mode) || !hasCanvasDocument(runtime.identity,parsed)) return denied();
  return context.observe===true ? { grant:context.grant, identity:parsed, observe:true } : { grant:context.grant, identity:parsed };
}
/** No parameter: an ordinary connection. Exactly one `stash_access=observe`: an observer. Anything else is refused. */
export function observeRequested(params: URLSearchParams): boolean {
  const values=params.getAll(OBSERVE_PARAM);
  if (values.length===0) return false;
  if (values.length===1 && values[0]===OBSERVE_VALUE) return true;
  return denied();
}
function registry(runtime: Runtime, identity: DocumentIdentity) {
  const canonical=parseDocumentName(identity.name);
  if (!canonical || canonical.workspaceId!==identity.workspaceId || canonical.canvasId!==identity.canvasId ||
      canonical.subdocGuid!==identity.subdocGuid || !hasCanvasDocument(runtime.identity,identity)) return denied();
}
/** A job's own reserved id is authoritative only while the exact stored job is in flight. */
function pendingJobItem(runtime:Runtime,context:Context,itemId:string):boolean{
  const g=context.grant;
  return g.purpose==="job" && g.jobId!==null && !!runtime.identity.db.prepare(`SELECT 1 FROM generation_jobs
    WHERE workspace_id=? AND requester_id=? AND canvas_id=? AND id=? AND item_id=?
    AND status IN ('initiated','in_progress')`).get(g.workspaceId,g.userId,g.canvasId,g.jobId,itemId);
}
function append(runtime: Runtime, context: Context, update: Uint8Array, reservedItem?:string) {
  // An observer never writes, whichever path reaches here.
  if (context.observe===true) return denied();
  // A membership/session revocation and this authorization/append serialize on the authority DB.
  // The short lock wait makes inability to establish authority a refusal.
  runInTransaction(runtime.identity.db,()=>{
    checked(runtime,context,context.identity.name);
    if(reservedItem && !pendingJobItem(runtime,context,reservedItem)) return denied();
    appendUpdate(runtime.db,context.identity,update);
  });
}
/** The validator's refusal. Hocuspocus closes the peer's document with this code and reason; the tab drops its
 * refused state and resyncs on the reason (useCanvasDoc). */
function refused(problem: string): never {
  throw Object.assign(new Error("invalid canvas update: "+problem),{code:4400,reason:UPDATE_REFUSED_REASON});
}
function updateAlreadyApplied(doc: Y.Doc, update: Uint8Array): boolean {
  try {
    return Y.snapshotContainsUpdate(Y.snapshot(doc), update);
  } catch {
    return false;
  }
}

function captureUpdates<T>(doc: Y.Doc, fn: () => T): { value: T; delta: Uint8Array | null } {
  const emitted: Uint8Array[] = [];
  const collect = (u: Uint8Array) => { emitted.push(u); };
  doc.on("update", collect);
  try {
    const value = fn();
    const delta = emitted.length === 0 ? null : emitted.length === 1 ? emitted[0]! : Y.mergeUpdates(emitted);
    return { value, delta };
  } finally {
    doc.off("update", collect);
  }
}

/** The server's own init delta for a stored state, or null when the doc is already initialized. */
function initDelta(state: Uint8Array | null): Uint8Array | null {
  const scratch=new Y.Doc();
  try {
    if (state) Y.applyUpdate(scratch,state);
    return captureUpdates(scratch,()=>initDoc(scratch,"server")).delta;
  } finally { scratch.destroy(); }
}
/** Closes an observer's document connection when it sends an update the doc does not already contain. */
function observerWriteRefused(): never {
  throw Object.assign(new Error("observer connection is read only"),{code:4403,reason:"Canvas observer is read only"});
}

function verifyUpdate(runtime: Runtime, context: Context, document: Y.Doc, update: Uint8Array, connection?: Connection) {
  if (context.identity.subdocGuid!==null) {
    const scratch=new Y.Doc();
    try { Y.applyUpdate(scratch, Y.encodeStateAsUpdate(document));Y.applyUpdate(scratch,update); }
    finally {scratch.destroy();}
    return;
  }
  let reservedItem:string|undefined;
  const problem = updateProblem(document,update,{
    allowMissingGeneratedItem:id=>{if((reservedItem!==undefined&&reservedItem!==id)||!pendingJobItem(runtime,context,id))return false;reservedItem=id;return true;},
    resolveItem:id=>runtime.resolveItem(id,context.grant),
    onItemReadError: cause => {
      // A document-level close would leave the socket open. Close the transport so the provider retries the same doc.
      connection?.webSocket.close(1013, "Canvas item lookup unavailable");
      throw new Error("canvas item lookup unavailable", { cause });
    },
    mediaPathPrefix: runtime.mode==="google" ? "/w/"+context.identity.workspaceId : "",
    subdocExists:guid=>hasCanvasDocument(runtime.identity,{...context.identity,subdocGuid:guid}),
  });
  if (problem) refused(problem);
  return reservedItem;
}
/** The authentication hook's complete admission decision, with no transport or document-load side effects. */
export function admitCanvas(identity:IdentityStore,mode:SyncMode,origin:string|undefined,origins:string[],port:number,
  documentName:string,token:string,requestHeaders:Headers,remote:RemoteOpen=readRemoteOpen(mode,process.env)):Context{
  const doc=parseDocumentName(documentName);
  const grant=checkSyncGrant(identity,token,mode);
  if (!doc || !grant || grant.workspaceId!==doc.workspaceId || grant.canvasId!==doc.canvasId || !hasCanvasDocument(identity,doc)) return denied();
  const host=requestHeaders.get("host"), pageOrigin=requestHeaders.get("origin");
  if (mode==="google") {
    if (grant.purpose==="browser") {
      if (host!==new URL(origin!).host || pageOrigin!==origin) return denied();
    } else if (pageOrigin!==null || !["127.0.0.1","localhost","[::1]"].some(h=>host===h+":"+port)) return denied();
  } else {
    if (openPlaceProblem(remote,{headers:requestHeaders,allowedOrigins:origins},
      (remote.origin || remote.syncHost) && grant.purpose !== "browser" ? "internal-ws" : "browser-ws")) return denied();
  }
  return {grant,identity:doc};
}

export async function startSyncServer(opts: SyncServerOptions): Promise<SyncServerHandle> {
  const mode=opts.mode ?? process.env.STASH_AUTH_MODE;
  if (mode!=="open" && mode!=="google") throw new Error("STASH_AUTH_MODE must be open or google");
  const remote = readRemoteOpen(mode,process.env);
  const identity=opts.identity ?? getIdentityStore();
  requireCanvasPhase(identity);
  identity.db.exec("PRAGMA busy_timeout=200;");
  let origin:string|undefined;
  if(mode==="google"){
    let configured:URL;
    try{configured=new URL(opts.canonicalOrigin ?? process.env.STASH_PUBLIC_ORIGIN ?? "");}
    catch{throw new Error("canonical HTTPS origin required");}
    if(configured.protocol!=="https:"||configured.pathname!=="/"||configured.username||configured.password||configured.search||configured.hash)
      throw new Error("canonical HTTPS origin required");
    origin=configured.origin;
  }
  if (opts.address && opts.address!=="127.0.0.1") throw new Error("sync must bind loopback");
  const db=openCanvasDb(opts.dbPath);
  const runtime: Runtime={identity,mode,db,gate:new DocumentGate(),resolveItem:opts.resolveItem ?? ((id,scope)=>defaultResolveItem(identity,scope,id))};
  const origins=opts.allowedOrigins ?? allowedOrigins();
  const docIdentities=new WeakMap<Document,DocumentIdentity>();
  const releases=new WeakMap<Connection,()=>void>();
  const server:Server<Context>=new Server<Context>({
    port:opts.port,address:"127.0.0.1",quiet:true,stopOnSignals:false,debounce:300,maxDebounce:2000,
    websocketOptions:{maxPayload:MAX_MESSAGE_BYTES+64*1024},
    async onAuthenticate({documentName,token,requestHeaders,requestParameters,connectionConfig}) {
      const observe=observeRequested(requestParameters);
      const admitted=admitCanvas(identity,mode,origin,origins,server.address.port,documentName,token,requestHeaders,remote);
      if (!observe) return admitted;
      // Observers read the main canvas doc only, and only once it is initialized. Hocuspocus shares one load per
      // doc name, so the refusal comes here, before any load, and a browser opening at the same moment is unaffected.
      if (admitted.identity.subdocGuid!==null || initDelta(loadDocState(db,documentName))) return denied();
      connectionConfig.readOnly=true;
      return {...admitted,observe:true};
    },
    async beforeHandleAwareness({context,states,removedClients}) {
      // An observer has no presence: its states and removals are dropped before they reach the document.
      if (context?.observe===true) { states.clear(); removedClients.clear(); }
    },
    async beforeHandleMessage({update,documentName,connection,context}) {
      if (update.byteLength>MAX_MESSAGE_BYTES) throw Object.assign(new Error("sync message too large"),{code:1009,reason:"Message Too Big"});
      const release=await runtime.gate.enter(documentName);
      try {
        checked(runtime,context,documentName);
        if (!connection.document.hasConnection(connection)) return denied();
        releases.set(connection,release);
      } catch (e) { release(); throw e; }
    },
    async afterHandleMessage({connection}) {
      releases.get(connection)?.();
      releases.delete(connection);
    },
    async beforeSync({type,payload,document,documentName,context,connection}) {
      const actor=checked(runtime,context,documentName);
      if (!document.hasConnection(connection)) return denied();
      if (type!==1 && type!==2) return;
      if (updateAlreadyApplied(document as unknown as Y.Doc,payload)) return;
      // A new update from an observer closes its connection before validation or storage.
      if (actor.observe===true) return observerWriteRefused();
      const reservedItem=verifyUpdate(runtime,actor,document as unknown as Y.Doc,payload,connection);
      // HP awaits beforeSync; the update is committed here, before the receiver applies/broadcasts/acks it.
      append(runtime,actor,payload,reservedItem);
    },
    async onLoadDocument({document,documentName,context}) {
      // Admission already happened. At the storage boundary recheck the server-owned identity.
      const actor=checked(runtime,context,documentName);
      docIdentities.set(document,actor.identity);
      const state=loadDocState(db,documentName);
      if (state) Y.applyUpdate(document as unknown as Y.Doc,state);
      if (actor.identity.subdocGuid===null) {
        const delta=initDelta(state);
        if (delta && !updateAlreadyApplied(document as unknown as Y.Doc,delta)) {
          // Final guard: an observer's load never initializes (the load fails, nothing persists or stays loaded).
          if (actor.observe===true) return denied();
          append(runtime,actor,delta);
          Y.applyUpdate(document as unknown as Y.Doc,delta);
        }
      }
    },
    async onStoreDocument({document}) {
      const doc=docIdentities.get(document);
      if (!doc) return denied();
      const release=await runtime.gate.enter(doc.name);
      try {
        // Compact committed rows, never a live actor's uncommitted state.
        registry(runtime,doc);
        const state=loadDocState(db,doc.name);
        if (state) compactDoc(db,doc,state);
      } finally { release(); }
    },
  });
  runtimes.set(server.hocuspocus,runtime);
  try { await server.listen(); } catch(e) { db.close(); throw e; }
  let stopped=false;
  const closing=new WeakSet<Connection>();
  const sweep=setInterval(()=>{
    for (const document of server.hocuspocus.documents.values()) {
      for(const connection of document.getConnections()) {
        if(closing.has(connection))continue;
        try { checked(runtime,connection.context,document.name); }
        catch {
          closing.add(connection);
          // A message already durably admitted under this gate may finish before logical close.
          // Never close the shared WebSocket or another editor's connection.
          void runtime.gate.enter(document.name).then(release=>{
            try{
              if(!stopped&&document.hasConnection(connection))
                connection.close({code:4403,reason:"Canvas authority ended"});
            }finally{release();closing.delete(connection);}
          });
        }
      }
    }
  },1000);
  sweep.unref();
  return {port:server.address.port,hocuspocus:server.hocuspocus,db,async stop(){
    if(stopped) return;
    stopped=true;
    clearInterval(sweep);
    try {await server.destroy();} finally {runtimes.delete(server.hocuspocus);db.close();}
  }};
}

/** Direct callers must carry a verified grant, and work on a scratch doc until the checked durable append. */
export async function withDoc<T>(hocus: Hocuspocus, name: string, grant: CheckedGrant, fn:(doc:Y.Doc)=>T): Promise<T> {
  const runtime=runtimes.get(hocus), identity=parseDocumentName(name);
  if (!runtime || !identity) return denied();
  const context=checked(runtime,{grant,identity},name);
  const conn=await hocus.openDirectConnection(name,context);
  const release=await runtime.gate.enter(name);
  const scratch=new Y.Doc();
  try {
    checked(runtime,context,name);
    const live=conn.document as unknown as Y.Doc;
    Y.applyUpdate(scratch,Y.encodeStateAsUpdate(live));
    const vector=Y.encodeStateVector(scratch);
    const hadPending=scratch.store.pendingStructs!==null||scratch.store.pendingDs!==null;
    const {value,delta:captured}=captureUpdates(scratch,()=>{
      const out=fn(scratch);
      if (out instanceof Promise) throw new Error("direct document callbacks must be synchronous");
      return out;
    });
    const hasPending=hadPending||scratch.store.pendingStructs!==null||scratch.store.pendingDs!==null;
    const delta=hasPending ? Y.encodeStateAsUpdate(scratch,vector) : captured;
    if(delta && delta.length>2 && !updateAlreadyApplied(live,delta)){
      const reservedItem=verifyUpdate(runtime,context,live,delta);
      append(runtime,context,delta,reservedItem);
      await conn.transact(doc=>Y.applyUpdate(doc as unknown as Y.Doc,delta));
    }
    return value;
  } finally {scratch.destroy();release();await conn.disconnect();}
}


/** Register and seed a new subdocument in the same checked operation. Never replace an existing target. */
export async function registerSubdocCopy(hocus:Hocuspocus,sourceName:string,targetName:string,grant:CheckedGrant,state:Uint8Array):Promise<void>{
  const runtime=runtimes.get(hocus),source=parseDocumentName(sourceName),target=parseDocumentName(targetName);
  if(!runtime||!source?.subdocGuid||!target?.subdocGuid||sourceName===targetName||
    source.canvasId!==target.canvasId||source.workspaceId!==target.workspaceId)return denied();
  const sourceContext={grant,identity:source};
  const release=await runtime.gate.enter(targetName);
  try{
    runInTransaction(runtime.identity.db,()=>{
      checked(runtime,sourceContext,sourceName);
      if(hasCanvasDocument(runtime.identity,target)||loadDocState(runtime.db,targetName)||hocus.documents.has(targetName))throw new Error("subdocument target already exists");
      runtime.identity.db.prepare("INSERT INTO canvas_subdocs VALUES (?,?,?)").run(target.workspaceId,target.canvasId,target.subdocGuid);
      append(runtime,{grant,identity:target},state);
    });
  }finally{release();}
}
