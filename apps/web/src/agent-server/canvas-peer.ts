/**
 * Server-side canvas peer (owner: Agent-A). The web server and the sync server are separate processes, so the job
 * runner writes placeholders and results as a Hocuspocus client: open the granted full document name on the sync URL
 * (STASH_SYNC_URL, else NEXT_PUBLIC_STASH_SYNC_URL, else ws://127.0.0.1:5331), wait for onSynced, run @stash/doc
 * agent ops inside `fn`, wait until the server acknowledges (no unsynced changes), disconnect.
 * Same pattern as src/canvas/place-on-canvas.ts; packages/agent/src has its own copy for the MCP server (web never
 * imports @stash/agent and next.config.ts stays untouched). Node's global WebSocket sends no Origin header; the sync server requires a checked grant.
 */
import { HocuspocusProvider } from "@hocuspocus/provider";
import { ensurePersonalOwner,getIdentityStore,mintSyncGrant,liveAgentRun } from "@stash/data";
import { canvasDocName, parseDocumentName, createCanvasDoc } from "@stash/doc";
import type * as Y from "yjs";
import type { StoreScope } from "@stash/schema";

const DEFAULT_SYNC_URL = "ws://127.0.0.1:5331";

/** The sync server's URL; remote-open and Google require explicit private WS, never the browser WSS URL. */
export function serverSyncUrl(settings: Record<string, string | undefined> = process.env): string {
  if(settings.STASH_AUTH_MODE==="google" || settings.STASH_OPEN_REMOTE_ORIGIN !== undefined || settings.STASH_OPEN_REMOTE_SYNC_HOST !== undefined){
    const raw=settings.STASH_SYNC_URL,port=/^ws:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(raw??"")?.[1];
    if(!port||Number(port)>65535)throw new CanvasPeerError("explicit loopback sync URL required");
    return raw!;
  }
  const raw = settings.STASH_SYNC_URL || settings.NEXT_PUBLIC_STASH_SYNC_URL || DEFAULT_SYNC_URL;
  try {
    const u = new URL(raw);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
    if ((u.protocol === "ws:" || u.protocol === "wss:") && loopback && !u.username && !u.password) return raw;
  } catch {
    /* falls through */
  }
  console.warn("[agent] STASH_SYNC_URL is not a loopback ws URL; using the default");
  return DEFAULT_SYNC_URL;
}

export class CanvasPeerError extends Error {}

/** Trusted loopback callers in open mode may explicitly request a sessionless personal grant. */
export function openCanvasPeerGrant(canvasId:string){
  if(process.env.STASH_AUTH_MODE!=="open")throw new CanvasPeerError("explicit authorized job grant required");
  const store=getIdentityStore(),scope=ensurePersonalOwner(store);
  const grant=mintSyncGrant(store,{...scope,canvasId,sessionId:null,purpose:"browser",jobId:null},"open");
  if(!grant)throw new CanvasPeerError("canvas grant refused");
  return {...grant,documentName:canvasDocName(scope.workspaceId,canvasId)};
}
/** Web-side inspection uses the same run authority as the MCP child. */
export function runCanvasPeerGrant(runId:string,canvasId:string){
  const store=getIdentityStore(),actor=liveAgentRun(store,runId);
  if(!actor||actor.canvasId!==canvasId)throw new CanvasPeerError("canvas grant refused");
  const grant=mintSyncGrant(store,{...actor,canvasId,jobId:null,purpose:"run"},"google");
  if(!grant)throw new CanvasPeerError("canvas grant refused");
  return {...grant,documentName:canvasDocName(actor.workspaceId,canvasId)};
}
/** Generation placeholders require the in-flight job's grant, never a browser grant. */
export function openJobCanvasPeerGrant(scope:StoreScope,canvasId:string,jobId:string){
  if(process.env.STASH_AUTH_MODE!=="open")throw new CanvasPeerError("generation canvas peer is fenced");
  const grant=mintSyncGrant(getIdentityStore(),{...scope,canvasId,sessionId:null,purpose:"job",jobId},"open");
  if(!grant)throw new CanvasPeerError("canvas job grant refused");
  return {...grant,documentName:canvasDocName(scope.workspaceId,canvasId)};
}
export async function withCanvasPeer<T>(documentName: string, fn: (doc: Y.Doc) => T, opts: { token?:string; timeoutMs?: number; syncUrl?: string } = {}): Promise<T> {
  const identity=parseDocumentName(documentName);
  if(!identity||!opts.token||identity.subdocGuid!==null)throw new CanvasPeerError("explicit canvas grant and full document name required");
  const deadline = Date.now() + (opts.timeoutMs ?? 10_000);
  const left = () => Math.max(0, deadline - Date.now());
  const doc = createCanvasDoc();
  let provider: HocuspocusProvider | null = null;
  try {
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        provider = new HocuspocusProvider({
          url: opts.syncUrl ?? serverSyncUrl(),
          name: documentName,
          token:opts.token,
          document: doc,
          onSynced: ({ state }) => state && resolve(),
          onAuthenticationFailed: () => reject(new CanvasPeerError("the sync server refused the canvas")),
          onClose: ({event})=>{if(event.reason)reject(new CanvasPeerError("canvas connection closed"));},
        });
      }),
      left(),
      "the sync server did not answer",
    );
    const p = provider as unknown as HocuspocusProvider;
    const out = fn(doc);
    let check = () => {};
    let closed=()=>{};
    try {
      await withTimeout(
        new Promise<void>((resolve,reject) => {
          closed=()=>reject(new CanvasPeerError("canvas connection closed before acknowledgement"));
          p.on("close",closed);
          p.on("authenticationFailed",closed);
          check = () => {
            if (!p.hasUnsyncedChanges) resolve();
          };
          p.on("unsyncedChanges", check);
          check();
        }),
        left(),
        "the sync server did not confirm the write",
      );
    } finally {
      p.off("unsyncedChanges", check);
      p.off("close",closed);
      p.off("authenticationFailed",closed);
    }
    return out;
  } finally {
    (provider as HocuspocusProvider | null)?.destroy();
    doc.destroy();
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => (t = setTimeout(() => reject(new CanvasPeerError(message)), ms)))]).finally(() =>
    clearTimeout(t),
  );
}
