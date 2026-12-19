import { HocuspocusProvider, type ConstructableOutgoingMessage } from "@hocuspocus/provider";
import { canvasDocName, createCanvasDoc, parseDocumentName, UPDATE_REFUSED_REASON } from "@stash/doc";
import * as Y from "yjs";
import { CanvasWriteRefused, ToolError } from "./errors";

type ProviderEvent = "synced" | "unsyncedChanges" | "authenticationFailed";
const OBSERVE_QUERY = "?stash_access=observe", GRANT_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
/**
 * A writer peer asks the sync server for exact removals (apps/sync server.ts EXACT_PARAM): an update of its that removes
 * a node or group no longer as it saw it (a person removed or edited it first) is refused whole, with this reason, and
 * the person's change stays. Keep both strings equal to apps/sync's EXACT_PARAM/EXACT_VALUE and STALE_REMOVAL_REASON.
 */
const EXACT_QUERY = "stash_exact=removals";
export const STALE_REMOVAL_REASON = "Canvas removal refused";
const RELOADED = "this run's copy of the canvas is reloaded on its next call, so look at the canvas again";
const REFUSALS: Record<string, string> = {
  [STALE_REMOVAL_REASON]: `the sync server refused a removal because the canvas changed first (a person removed or edited the same nodes) and kept their change; ${RELOADED}`,
  [UPDATE_REFUSED_REASON]: `the sync server refused a change as invalid; ${RELOADED}`,
};
const LOST_EXACT = `the connection to the canvas dropped before the sync server confirmed a removal; ${RELOADED}`;
class CanvasProvider extends HocuspocusProvider {
  get socketOpen(): boolean { return this.configuration.websocketProvider.webSocket?.readyState === WebSocket.OPEN; }
  override send(message: ConstructableOutgoingMessage, args: unknown): void { if (this.socketOpen) super.send(message, args); }
  override documentUpdateHandler(update: Uint8Array, origin: unknown): void { if (this.isAuthenticated && this.socketOpen) super.documentUpdateHandler(update, origin); }
}
class ObserveProvider extends CanvasProvider { override documentUpdateHandler(): void {} }

function waitFor(p: HocuspocusProvider, events: ProviderEvent[], done: () => boolean, timeoutMs: number, message: string): Promise<void> {
  if (done()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const off = () => { clearTimeout(t); for (const e of events) p.off(e, check); };
    const check = () => { if (done()) { off(); resolve(); } };
    const t = setTimeout(() => { off(); reject(new ToolError(message)); }, timeoutMs);
    for (const e of events) p.on(e, check);
  });
}

type OpenOptions = { url: string; canvasId: string; documentName: string; token: string | (() => Promise<string>); agentName: string; timeoutMs?: number; observe?: true };

/** A provider synced on a fresh canvas copy, or the open's error. */
async function connect(o: OpenOptions, observe: boolean, timeoutMs: number): Promise<{ doc: Y.Doc; provider: CanvasProvider }> {
  const doc = createCanvasDoc();
  let provider!: CanvasProvider;
  await new Promise<void>((resolve, reject) => {
    const fail = (e: Error) => { clearTimeout(t); provider?.destroy(); doc.destroy(); reject(e); };
    const t = setTimeout(() => fail(new Error(`could not sync canvas ${o.canvasId} within ${timeoutMs} ms; is the sync server running?`)), timeoutMs);
    const Provider = observe ? ObserveProvider : CanvasProvider;
    provider = new Provider({
      url: observe ? o.url.replace(/\/+$/, "") + OBSERVE_QUERY : o.url + (o.url.includes("?") ? "&" : "?") + EXACT_QUERY, ...(observe ? { awareness: null } : {}),
      name: o.documentName, token: o.token, document: doc,
      onSynced: ({ state }) => { if (!state) return; if (observe && provider.authorizedScope !== "readonly") return fail(new Error("the sync server did not admit the observer read only")); clearTimeout(t); resolve(); },
      onAuthenticationFailed: () => fail(new Error("the sync server refused the canvas")),
    });
  });
  if (!observe) provider.setAwarenessField("user", { name: o.agentName, kind: "agent" });
  return { doc, provider };
}

export class CanvasPeer {
  private current: { doc: Y.Doc; provider: CanvasProvider };
  /** Set when the server refused a write, or the connection dropped under an unconfirmed exact removal. */
  private broken: CanvasWriteRefused | null = null;
  private exactPending = false;
  private reopening: Promise<void> | null = null;
  private readonly onBreak = new Set<() => void>();

  private constructor(readonly canvasId: string, first: { doc: Y.Doc; provider: CanvasProvider }, private readonly timeoutMs: number, readonly workspaceId: string, readonly observe: boolean, private readonly o: OpenOptions) {
    this.current = first;
    this.watch(first.provider);
  }

  static async open(o: OpenOptions): Promise<CanvasPeer> {
    const identity = parseDocumentName(o.documentName);
    if (!identity || identity.canvasId !== o.canvasId || identity.subdocGuid !== null || !o.token) throw new Error("explicit canvas grant required");
    const observe = o.observe === true;
    if (observe && o.url.includes("?")) throw new Error("observer sync URL must carry no query");
    const timeoutMs = o.timeoutMs ?? 10_000;
    return new CanvasPeer(o.canvasId, await connect(o, observe, timeoutMs), timeoutMs, identity.workspaceId, observe, o);
  }
  /** The canvas copy. A refused write replaces it on the next ready(), so read it there, never keep it across calls. */
  get doc(): Y.Doc { return this.current.doc; }
  get provider(): CanvasProvider { return this.current.provider; }

  private watch(provider: CanvasProvider): void {
    provider.on("close", ({ event }: { event?: { reason?: unknown } }) => {
      if (provider !== this.current.provider || this.broken) return;
      const reason = typeof event?.reason === "string" ? event.reason : "";
      const refused = Object.hasOwn(REFUSALS, reason) ? REFUSALS[reason]! : null;
      // a dropped socket resends unsent writes in its next sync step 2, which the server does not check for exact
      // removals: under an unconfirmed one the peer stops here instead, and reloads its copy
      if (!refused && !this.exactPending) return;
      this.broken = new CanvasWriteRefused(refused ? reason : "connection lost", refused ?? LOST_EXACT);
      for (const notify of [...this.onBreak]) notify();
      setTimeout(() => { try { provider.destroy(); } catch { /* already gone */ } }, 0);
    });
  }
  /** A fresh copy from the server after a refusal: whatever this peer wrote that the server did not store is dropped. */
  private reopen(): Promise<void> {
    return (this.reopening ??= (async () => {
      const old = this.current;
      try { old.provider.destroy(); } catch { /* already gone */ }
      this.current = await connect(this.o, this.observe, this.timeoutMs);
      this.watch(this.current.provider);
      this.broken = null;
      this.exactPending = false;
      old.doc.destroy();
    })().catch((e) => { throw new ToolError(e instanceof Error ? e.message.slice(0, 300) : "could not reload the canvas"); }).finally(() => { this.reopening = null; }));
  }
  async ready(): Promise<void> {
    if (this.broken) await this.reopen();
    return waitFor(this.provider, ["synced"], () => this.provider.synced, this.timeoutMs, "lost the sync connection and it did not come back");
  }
  live(): boolean { return !this.broken && this.provider.socketOpen && this.provider.synced; }
  /**
   * Applies an update the sync server checks as an exact removal: sent at once as its own update message, never in a
   * later sync step 2 (a dropped connection before the server confirms it breaks the peer instead). `doc` must be the
   * copy the update was made from.
   */
  applyExact(doc: Y.Doc, update: Uint8Array, origin: unknown): void {
    if (this.observe) throw new ToolError("an observer cannot write to the canvas");
    if (doc !== this.doc) throw new ToolError("the canvas copy was reloaded while this change was prepared");
    const p = this.provider;
    if (this.broken || !p.socketOpen || !p.isAuthenticated) throw new ToolError("the connection to the canvas is not live");
    this.exactPending = true;
    Y.applyUpdate(doc, update, origin);
  }
  flush(): Promise<void> {
    if (this.observe) return Promise.reject(new ToolError("an observer cannot write to the canvas"));
    if (this.broken) return Promise.reject(this.broken);
    const p = this.provider;
    return new Promise<void>((resolve, reject) => {
      const broke = () => { this.onBreak.delete(broke); reject(this.broken); };
      this.onBreak.add(broke);
      waitFor(p, ["synced", "unsyncedChanges"], () => p.socketOpen && p.isAuthenticated && p.synced && !p.hasUnsyncedChanges, this.timeoutMs, "the sync server did not confirm the write").then(
        () => { this.onBreak.delete(broke); if (this.broken) return reject(this.broken); this.exactPending = false; resolve(); },
        (e) => { this.onBreak.delete(broke); reject(this.broken ?? e); },
      );
    });
  }
  close(): void {
    try { this.provider.destroy(); } catch { /* destroyed already after a refusal */ }
    this.doc.destroy();
  }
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

async function parseGrant(res: Response, validDoc: (docName: unknown) => boolean): Promise<{ documentName: string; token: string }> {
  if (!res.ok) throw new Error("canvas grant refused");
  const g = (await res.json().catch(() => null)) as { documentName?: unknown; token?: unknown } | null;
  if (!g || typeof g !== "object" || typeof g.documentName !== "string" || !validDoc(g.documentName) || typeof g.token !== "string" || !GRANT_TOKEN_RE.test(g.token))
    throw new Error("canvas grant refused");
  return { documentName: g.documentName, token: g.token };
}

export async function fetchOpenPeerGrant(api: string, canvasId: string, signal?: AbortSignal): Promise<{ documentName: string; token: string }> {
  const url = new URL(api);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.protocol !== "http:" || url.username || url.password) throw new Error("loopback grant endpoint required");
  const res = await fetch(api.replace(/\/$/, "") + `/canvases/${encodeURIComponent(canvasId)}/sync-grant`, { method: "POST", headers: { origin: url.origin }, redirect: "error", ...(signal ? { signal } : {}) });
  return parseGrant(res, (d) => d === canvasDocName("personal", canvasId));
}

export async function fetchRunPeerGrant(api: (path: string, init?: RequestInit) => Promise<Response>, canvasId: string) {
  const res = await api(`/canvases/${encodeURIComponent(canvasId)}/sync-grant`, { method: "POST" });
  return parseGrant(res, (d) => { const id = typeof d === "string" ? parseDocumentName(d) : null; return !!id && id.canvasId === canvasId && id.subdocGuid === null; });
}
