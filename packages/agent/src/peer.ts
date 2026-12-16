/**
 * The MCP server's membership of its one canvas doc (port of morphic-studio-clone agent/src/session.ts, trimmed):
 * a Hocuspocus peer on the granted workspace document with awareness (name, kind "agent"). Node's global WebSocket is used (no
 * `ws` package); it sends no Origin header and needs an explicit grant. `open` waits for
 * onSynced; `flush` waits until the server has acknowledged every local update.
 * An observe peer (2026-12-12) asks the sync server for a read-only connection, has no awareness, sends no local
 * update and has no usable `flush`.
 */
import { HocuspocusProvider, type ConstructableOutgoingMessage } from "@hocuspocus/provider";
import { canvasDocName, parseDocumentName, createCanvasDoc } from "@stash/doc";
import type * as Y from "yjs";
import { ToolError } from "./errors";

type ProviderEvent = "synced" | "unsyncedChanges" | "authenticationFailed";

/** The reconnect handshake sends the current Y.Doc, including edits made without a socket. */
class CanvasProvider extends HocuspocusProvider {
  get socketOpen(): boolean {
    return this.configuration.websocketProvider.webSocket?.readyState === WebSocket.OPEN;
  }

  override send(message: ConstructableOutgoingMessage, args: unknown): void {
    // The provider resets its pending count on reconnect. Frames queued by an old socket would still send
    // and their acknowledgements could clear the new connection's count before its own writes were applied.
    if (this.socketOpen) super.send(message, args);
  }

  override documentUpdateHandler(update: Uint8Array, origin: unknown): void {
    // Edits made before authentication are covered by the handshake's one acknowledgement.
    if (this.isAuthenticated && this.socketOpen) super.documentUpdateHandler(update, origin);
  }
}

/** An observer's provider never sends a local document update. */
class ObserveProvider extends CanvasProvider {
  override documentUpdateHandler(): void {}
}

/** The sync server's read-only request parameter (apps/sync/src/server.ts OBSERVE_PARAM and OBSERVE_VALUE). */
const OBSERVE_QUERY = "?stash_access=observe";

/** Resolve once `done()` holds, re-checking on each provider event; reject with `message` after timeoutMs. */
function waitFor(p: HocuspocusProvider, events: ProviderEvent[], done: () => boolean, timeoutMs: number, message: string): Promise<void> {
  if (done()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const off = () => {
      clearTimeout(t);
      for (const e of events) p.off(e, check);
    };
    const check = () => {
      if (done()) {
        off();
        resolve();
      }
    };
    const t = setTimeout(() => {
      off();
      reject(new ToolError(message));
    }, timeoutMs);
    for (const e of events) p.on(e, check);
  });
}

export class CanvasPeer {
  private constructor(
    readonly canvasId: string,
    readonly doc: Y.Doc,
    readonly provider: CanvasProvider,
    private readonly timeoutMs: number,
    readonly workspaceId:string,
    readonly observe = false,
  ) {}

  /** `token` may be a function: the provider calls it on every connect, so a reconnect can bring a fresh grant. */
  static async open(o: { url: string; canvasId: string; documentName:string; token:string|(()=>Promise<string>); agentName: string; timeoutMs?: number; observe?: true }): Promise<CanvasPeer> {
    const identity=parseDocumentName(o.documentName);
    if(!identity||identity.canvasId!==o.canvasId||identity.subdocGuid!==null||!o.token)throw new Error("explicit canvas grant required");
    const observe=o.observe===true;
    if(observe&&o.url.includes("?"))throw new Error("observer sync URL must carry no query");
    const timeoutMs = o.timeoutMs ?? 10_000;
    const doc = createCanvasDoc();
    let provider!: CanvasProvider;
    await new Promise<void>((resolve, reject) => {
      const fail = (e: Error) => {
        clearTimeout(t);
        provider?.destroy();
        doc.destroy();
        reject(e);
      };
      const t = setTimeout(() => fail(new Error(`could not sync canvas ${o.canvasId} within ${timeoutMs} ms; is the sync server running?`)), timeoutMs);
      const Provider = observe ? ObserveProvider : CanvasProvider;
      provider = new Provider({
        url: observe ? o.url.replace(/\/+$/, "") + OBSERVE_QUERY : o.url,
        ...(observe ? { awareness: null } : {}),
        name: o.documentName,
        token:o.token,
        document: doc,
        onSynced: ({ state }) => {
          if (!state) return;
          // Fail closed: an observer that the server did not admit read-only never hands out its doc.
          if (observe && provider.authorizedScope !== "readonly") return fail(new Error("the sync server did not admit the observer read only"));
          clearTimeout(t);
          resolve();
        },
        onAuthenticationFailed: () => fail(new Error("the sync server refused the canvas")),
      });
    });
    if (!observe) provider.setAwarenessField("user", { name: o.agentName, kind: "agent" });
    return new CanvasPeer(o.canvasId, doc, provider, timeoutMs,identity.workspaceId,observe);
  }

  /** In sync with the server (again, after a reconnect). */
  ready(): Promise<void> {
    return waitFor(this.provider, ["synced"], () => this.provider.synced, this.timeoutMs, "lost the sync connection and it did not come back");
  }

  /** The socket is open and the copy is in sync with the server now. */
  live(): boolean {
    return this.provider.socketOpen && this.provider.synced;
  }

  /** Every local update acknowledged by the server. */
  flush(): Promise<void> {
    if (this.observe) return Promise.reject(new ToolError("an observer cannot write to the canvas"));
    const p = this.provider;
    return waitFor(p, ["synced", "unsyncedChanges"], () => p.socketOpen && p.isAuthenticated && p.synced && !p.hasUnsyncedChanges, this.timeoutMs, "the sync server did not confirm the write");
  }

  close(): void {
    this.provider.destroy();
    this.doc.destroy();
  }
}


/**
 * The token for each connect of one peer (fixback D item 5): the grant already fetched for the first connect, a fresh
 * grant for every later one, since a grant outlives no reconnect past its TTL. A refusal from the grant route or a fresh
 * grant for another document rejects; the provider then reports authenticationFailed (no unhandled rejection). A fetch
 * that fails in transport (network down, connection reset) returns the last grant it had, as a fixed token did; the
 * next connect tries the fetch again.
 */
export function freshGrantToken(first:{documentName:string;token:string},fetchGrant:()=>Promise<{documentName:string;token:string}>):()=>Promise<string>{
  let unused:string|null=first.token;
  let last=first.token;
  return async()=>{
    if(unused!==null){const token=unused;unused=null;return token;}
    let grant:{documentName:string;token:string};
    try{grant=await fetchGrant();}
    catch(e){if(e instanceof Error&&e.message==="canvas grant refused")throw e;return last;}
    if(grant.documentName!==first.documentName)throw new Error("canvas grant refused");
    last=grant.token;
    return grant.token;
  };
}

/** Open-mode loopback web API is the authority; Google requests without a live session fail closed. */
export async function fetchOpenPeerGrant(api:string,canvasId:string,signal?:AbortSignal):Promise<{documentName:string;token:string}>{
  const url=new URL(api);
  if(!["127.0.0.1","localhost","[::1]"].includes(url.hostname)||url.protocol!=="http:"||url.username||url.password)throw new Error("loopback grant endpoint required");
  const response=await fetch(api.replace(/\/$/,"")+`/canvases/${encodeURIComponent(canvasId)}/sync-grant`,{method:"POST",headers:{origin:url.origin},redirect:"error",...(signal?{signal}:{})});
  if(!response.ok)throw new Error("canvas grant refused");
  let grant:{documentName?:unknown;token?:unknown};
  try{const raw:unknown=await response.json();if(!raw||typeof raw!=="object")throw new Error();grant=raw;}catch{throw new Error("canvas grant refused");}
  if(grant.documentName!==canvasDocName("personal",canvasId)||typeof grant.token!=="string"||! /^[A-Za-z0-9_-]{43}$/.test(grant.token))throw new Error("canvas grant refused");
  return {documentName:grant.documentName,token:grant.token};
}

/** Google-mode grants are returned only for the credential's own canvas. */
export async function fetchRunPeerGrant(api:(path:string,init?:RequestInit)=>Promise<Response>,canvasId:string){
  const response=await api(`/canvases/${encodeURIComponent(canvasId)}/sync-grant`,{method:"POST"});
  if(!response.ok)throw new Error("canvas grant refused");
  const grant=await response.json() as {documentName?:unknown;token?:unknown};
  const identity=typeof grant.documentName==="string"?parseDocumentName(grant.documentName):null;
  if(!identity||identity.canvasId!==canvasId||identity.subdocGuid!==null||typeof grant.token!=="string"||! /^[A-Za-z0-9_-]{43}$/.test(grant.token))throw new Error("canvas grant refused");
  return {documentName:grant.documentName as string,token:grant.token};
}
