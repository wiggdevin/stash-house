import { HocuspocusProvider, type ConstructableOutgoingMessage } from "@hocuspocus/provider";
import { canvasDocName, createCanvasDoc, parseDocumentName } from "@stash/doc";
import type * as Y from "yjs";
import { ToolError } from "./errors";

type ProviderEvent = "synced" | "unsyncedChanges" | "authenticationFailed";
const OBSERVE_QUERY = "?stash_access=observe";
const GRANT_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

class CanvasProvider extends HocuspocusProvider {
  get socketOpen(): boolean { return this.configuration.websocketProvider.webSocket?.readyState === WebSocket.OPEN; }
  override send(message: ConstructableOutgoingMessage, args: unknown): void { if (this.socketOpen) super.send(message, args); }
  override documentUpdateHandler(update: Uint8Array, origin: unknown): void { if (this.isAuthenticated && this.socketOpen) super.documentUpdateHandler(update, origin); }
}

class ObserveProvider extends CanvasProvider {
  override documentUpdateHandler(): void {}
}

function waitFor(p: HocuspocusProvider, events: ProviderEvent[], done: () => boolean, timeoutMs: number, message: string): Promise<void> {
  if (done()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const off = () => { clearTimeout(t); for (const e of events) p.off(e, check); };
    const check = () => { if (done()) { off(); resolve(); } };
    const t = setTimeout(() => { off(); reject(new ToolError(message)); }, timeoutMs);
    for (const e of events) p.on(e, check);
  });
}

export class CanvasPeer {
  private constructor(readonly canvasId: string, readonly doc: Y.Doc, readonly provider: CanvasProvider, private readonly timeoutMs: number, readonly workspaceId: string, readonly observe = false) {}

  static async open(o: { url: string; canvasId: string; documentName: string; token: string | (() => Promise<string>); agentName: string; timeoutMs?: number; observe?: true }): Promise<CanvasPeer> {
    const identity = parseDocumentName(o.documentName);
    if (!identity || identity.canvasId !== o.canvasId || identity.subdocGuid !== null || !o.token) throw new Error("explicit canvas grant required");
    const observe = o.observe === true;
    if (observe && o.url.includes("?")) throw new Error("observer sync URL must carry no query");
    const timeoutMs = o.timeoutMs ?? 10_000, doc = createCanvasDoc();
    let provider!: CanvasProvider;
    await new Promise<void>((resolve, reject) => {
      const fail = (e: Error) => { clearTimeout(t); provider?.destroy(); doc.destroy(); reject(e); };
      const t = setTimeout(() => fail(new Error(`could not sync canvas ${o.canvasId} within ${timeoutMs} ms; is the sync server running?`)), timeoutMs);
      const Provider = observe ? ObserveProvider : CanvasProvider;
      provider = new Provider({
        url: observe ? o.url.replace(/\/+$/, "") + OBSERVE_QUERY : o.url,
        ...(observe ? { awareness: null } : {}),
        name: o.documentName, token: o.token, document: doc,
        onSynced: ({ state }) => {
          if (!state) return;
          if (observe && provider.authorizedScope !== "readonly") return fail(new Error("the sync server did not admit the observer read only"));
          clearTimeout(t);
          resolve();
        },
        onAuthenticationFailed: () => fail(new Error("the sync server refused the canvas")),
      });
    });
    if (!observe) provider.setAwarenessField("user", { name: o.agentName, kind: "agent" });
    return new CanvasPeer(o.canvasId, doc, provider, timeoutMs, identity.workspaceId, observe);
  }

  ready(): Promise<void> { return waitFor(this.provider, ["synced"], () => this.provider.synced, this.timeoutMs, "lost the sync connection and it did not come back"); }
  live(): boolean { return this.provider.socketOpen && this.provider.synced; }
  flush(): Promise<void> {
    if (this.observe) return Promise.reject(new ToolError("an observer cannot write to the canvas"));
    const p = this.provider;
    return waitFor(p, ["synced", "unsyncedChanges"], () => p.socketOpen && p.isAuthenticated && p.synced && !p.hasUnsyncedChanges, this.timeoutMs, "the sync server did not confirm the write");
  }
  close(): void { this.provider.destroy(); this.doc.destroy(); }
}

export function freshGrantToken(first: { documentName: string; token: string }, fetchGrant: () => Promise<{ documentName: string; token: string }>): () => Promise<string> {
  let unused: string | null = first.token, last = first.token;
  return async () => {
    if (unused !== null) { const token = unused; unused = null; return token; }
    let grant: { documentName: string; token: string };
    try { grant = await fetchGrant(); } catch (e) { if (e instanceof Error && e.message === "canvas grant refused") throw e; return last; }
    if (grant.documentName !== first.documentName) throw new Error("canvas grant refused");
    return (last = grant.token);
  };
}

export async function fetchOpenPeerGrant(api: string, canvasId: string, signal?: AbortSignal): Promise<{ documentName: string; token: string }> {
  const url = new URL(api);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.protocol !== "http:" || url.username || url.password) throw new Error("loopback grant endpoint required");
  const res = await fetch(api.replace(/\/$/, "") + `/canvases/${encodeURIComponent(canvasId)}/sync-grant`, { method: "POST", headers: { origin: url.origin }, redirect: "error", ...(signal ? { signal } : {}) });
  if (!res.ok) throw new Error("canvas grant refused");
  const grant = (await res.json().catch(() => null)) as { documentName?: unknown; token?: unknown } | null;
  if (!grant || typeof grant !== "object" || grant.documentName !== canvasDocName("personal", canvasId) || typeof grant.token !== "string" || !GRANT_TOKEN_RE.test(grant.token)) throw new Error("canvas grant refused");
  return { documentName: grant.documentName, token: grant.token };
}

export async function fetchRunPeerGrant(api: (path: string, init?: RequestInit) => Promise<Response>, canvasId: string) {
  const res = await api(`/canvases/${encodeURIComponent(canvasId)}/sync-grant`, { method: "POST" });
  if (!res.ok) throw new Error("canvas grant refused");
  const grant = (await res.json()) as { documentName?: unknown; token?: unknown };
  const identity = typeof grant.documentName === "string" ? parseDocumentName(grant.documentName) : null;
  if (!identity || identity.canvasId !== canvasId || identity.subdocGuid !== null || typeof grant.token !== "string" || !GRANT_TOKEN_RE.test(grant.token)) throw new Error("canvas grant refused");
  return { documentName: grant.documentName as string, token: grant.token };
}
