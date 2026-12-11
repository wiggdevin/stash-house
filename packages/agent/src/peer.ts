/**
 * The MCP server's membership of its one canvas doc (port of morphic-studio-clone agent/src/session.ts, trimmed):
 * a Hocuspocus peer on the granted workspace document with awareness (name, kind "agent"). Node's global WebSocket is used (no
 * `ws` package); it sends no Origin header and needs an explicit grant. `open` waits for
 * onSynced; `flush` waits until the server has acknowledged every local update.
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
  ) {}

  static async open(o: { url: string; canvasId: string; documentName:string; token:string; agentName: string; timeoutMs?: number }): Promise<CanvasPeer> {
    const identity=parseDocumentName(o.documentName);
    if(!identity||identity.canvasId!==o.canvasId||identity.subdocGuid!==null||!o.token)throw new Error("explicit canvas grant required");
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
      provider = new CanvasProvider({
        url: o.url,
        name: o.documentName,
        token:o.token,
        document: doc,
        onSynced: ({ state }) => {
          if (!state) return;
          clearTimeout(t);
          resolve();
        },
        onAuthenticationFailed: () => fail(new Error("the sync server refused the canvas")),
      });
    });
    provider.setAwarenessField("user", { name: o.agentName, kind: "agent" });
    return new CanvasPeer(o.canvasId, doc, provider, timeoutMs,identity.workspaceId);
  }

  /** In sync with the server (again, after a reconnect). */
  ready(): Promise<void> {
    return waitFor(this.provider, ["synced"], () => this.provider.synced, this.timeoutMs, "lost the sync connection and it did not come back");
  }

  /** Every local update acknowledged by the server. */
  flush(): Promise<void> {
    const p = this.provider;
    return waitFor(p, ["synced", "unsyncedChanges"], () => p.socketOpen && p.isAuthenticated && p.synced && !p.hasUnsyncedChanges, this.timeoutMs, "the sync server did not confirm the write");
  }

  close(): void {
    this.provider.destroy();
    this.doc.destroy();
  }
}


/** Open-mode loopback web API is the authority; Google requests without a live session fail closed. */
export async function fetchOpenPeerGrant(api:string,canvasId:string):Promise<{documentName:string;token:string}>{
  const url=new URL(api);
  if(!["127.0.0.1","localhost","[::1]"].includes(url.hostname)||url.protocol!=="http:"||url.username||url.password)throw new Error("loopback grant endpoint required");
  const response=await fetch(api.replace(/\/$/,"")+`/canvases/${encodeURIComponent(canvasId)}/sync-grant`,{method:"POST",headers:{origin:url.origin},redirect:"error"});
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
