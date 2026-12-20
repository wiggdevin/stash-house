import { HocuspocusProvider, type ConstructableOutgoingMessage } from "@hocuspocus/provider";
import { canvasDocName, createCanvasDoc, parseDocumentName, UPDATE_REFUSED_REASON } from "@stash/doc";
import * as Y from "yjs";
import { carryCanvasOrder } from "./canvas-order";
import { CanvasWriteRefused, ToolError } from "./errors";
import { noteWrite, writeMark } from "./write-marks";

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
/** Why the peer stopped, by the reason the sync server closed it with. */
const CAUSES: Record<string, string> = {
  [STALE_REMOVAL_REASON]: "the sync server refused a removal because the canvas changed first (a person removed or edited the same nodes) and kept their change",
  [UPDATE_REFUSED_REASON]: "the sync server refused a change as invalid",
};
const LOST = "connection lost", LOST_CAUSE = "the connection to the canvas dropped before the sync server confirmed a removal";
const stopped = (reason: string) => new CanvasWriteRefused(reason, `${CAUSES[reason] ?? LOST_CAUSE}; ${RELOADED}`);
const ownClock = (copy: Y.Doc, client: number) => Y.decodeStateVector(Y.encodeStateVector(copy)).get(client) ?? 0;
/**
 * The state a writer's change was made on goes to the sync server right before the change, as a stateless message:
 * the server checks an exact writer's removal against it, and refuses one sent without it (apps/sync server.ts
 * EXACT_BASE_PREFIX, exactBaseMessage). Keep the prefix and its encoding (a base64 Yjs state vector) equal to those.
 */
const EXACT_BASE_PREFIX = "stash_exact_base:";
export const exactBase = (stateVector: Uint8Array) => EXACT_BASE_PREFIX + Buffer.from(stateVector).toString("base64");
class CanvasProvider extends HocuspocusProvider {
  /**
   * Told of each change of this peer that removes a canvas entry: `sent` when it went out now, as its own update message
   * after the state it was made on, false when the connection was not live, so it went nowhere. Either way only that
   * update message is checked by the sync server: the same removal carried by the sync step 2 that follows a reconnect
   * is not, so the peer must never let it go that way (CanvasPeer.watch).
   */
  onRemoval: ((sent: boolean) => void) | null = null;
  get socketOpen(): boolean { return this.configuration.websocketProvider.webSocket?.readyState === WebSocket.OPEN; }
  override send(message: ConstructableOutgoingMessage, args: unknown): void { if (this.socketOpen) super.send(message, args); }
  override documentUpdateHandler(update: Uint8Array, origin: unknown, _doc?: Y.Doc, tr?: Y.Transaction): void {
    if (origin === this) return super.documentUpdateHandler(update, origin);
    // how far the running tool call's writes took this copy, sent or not: its confirmation is read against that
    noteWrite(this.document, ownClock(this.document, this.document.clientID));
    const removal = !!tr && removesEntry(tr);
    if (!this.isAuthenticated || !this.socketOpen) { if (removal) this.onRemoval?.(false); return; }
    if (removal) {
      this.onRemoval?.(true);
      // a change of this peer that removes a canvas entry is sent right after the state it was made on
      this.sendStateless(exactBase(Y.encodeStateVector(tr!.beforeState)));
    }
    super.documentUpdateHandler(update, origin);
  }
}
/** Whether a transaction deletes an entry of artboards or sections (a node or group, or a value set over one). */
function removesEntry(tr: Y.Transaction): boolean {
  if (!tr.deleteSet.clients.size) return false;
  const roots = new Set([tr.doc.share.get("artboards"), tr.doc.share.get("sections")]);
  let found = false;
  Y.iterateDeletedStructs(tr, tr.deleteSet, (s) => { if (!found && s instanceof Y.Item && s.parentSub !== null && roots.has(s.parent as never)) found = true; });
  return found;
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
  /** Set when the server refused a write, or the connection dropped under an unconfirmed removal. */
  private broken: CanvasWriteRefused | null = null;
  /** A removal of this peer went out and the sync server has not confirmed it yet (flush). */
  private exactPending = false;
  private reopening: Promise<void> | null = null;
  private readonly onBreak = new Set<() => void>();
  /** The copies a reload replaced, each with the reason the peer stopped. */
  private readonly retired = new WeakMap<Y.Doc, string>();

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
    // A dropped socket resends unconfirmed writes in its next sync step 2, which the server does not check as removals.
    // So under an unconfirmed removal of this peer, whichever tool made it (remove_nodes, a live panel's removal, a
    // paired agent's direct one), the peer stops instead and reloads its copy; and a removal made while the connection
    // is down stops it at once, so nothing ever resends it.
    provider.onRemoval = (sent) => {
      if (provider !== this.current.provider) return;
      if (sent) this.exactPending = true;
      else this.stop(provider, LOST);
    };
    provider.on("close", ({ event }: { event?: { reason?: unknown } }) => {
      const reason = typeof event?.reason === "string" ? event.reason : "";
      const refused = Object.hasOwn(CAUSES, reason);
      if (refused || this.exactPending) this.stop(provider, refused ? reason : LOST);
    });
  }
  /** Stops the peer on `provider`: its copy is reloaded on the next ready(), and nothing more is sent from this one. */
  private stop(provider: CanvasProvider, reason: string): void {
    if (provider !== this.current.provider || this.broken) return;
    this.broken = stopped(reason);
    for (const notify of [...this.onBreak]) notify();
    setTimeout(() => { try { provider.destroy(); } catch { /* already gone */ } }, 0);
  }
  /** A fresh copy from the server after a refusal: whatever this peer wrote that the server did not store is dropped. */
  private reopen(): Promise<void> {
    return (this.reopening ??= (async () => {
      const old = this.current;
      try { old.provider.destroy(); } catch { /* already gone */ }
      this.current = await connect(this.o, this.observe, this.timeoutMs);
      this.retired.set(old.doc, this.broken?.reason ?? LOST);
      // calls queued on the old copy and calls on the new one keep one order (canvas-order.ts)
      carryCanvasOrder(old.doc, this.current.doc);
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
  /**
   * Waits for the sync server to confirm this peer's writes. With `written`, the copy a call wrote to, it confirms that
   * copy (confirm()); without, the current copy, and a refusal or a dropped exact removal rejects with CanvasWriteRefused.
   */
  flush(written?: Y.Doc): Promise<void> {
    if (written) return this.confirm(written);
    if (this.observe) return Promise.reject(new ToolError("an observer cannot write to the canvas"));
    if (this.broken) return Promise.reject(this.broken);
    const p = this.provider;
    return new Promise<void>((resolve, reject) => {
      const broke = () => { this.onBreak.delete(broke); reject(this.broken); };
      this.onBreak.add(broke);
      waitFor(p, ["synced", "unsyncedChanges"], () => p.socketOpen && p.isAuthenticated && p.synced && !p.hasUnsyncedChanges, this.timeoutMs, "the sync server did not confirm the write").then(
        () => {
          this.onBreak.delete(broke);
          if (this.broken) return reject(this.broken);
          if (!p.hasUnsyncedChanges) this.exactPending = false; // everything sent so far, every removal included, is stored
          resolve();
        },
        (e) => { this.onBreak.delete(broke); reject(this.broken ?? e); },
      );
    });
  }
  /**
   * Waits until the sync server holds what the running tool call wrote in `written`, a copy of the canvas this peer gave
   * out. While that copy is current and nothing is refused, this is flush(). When a reload replaced it, or the server
   * refuses a write while this waits, the answer is read from the reloaded copy, which came from the server: the call's
   * writes under the copy's own client id are there, or this rejects with CanvasWriteRefused and they never reached the
   * canvas. A call that kept a copy across a reload, and wrote to it, thus never reports a write that went nowhere.
   * What the call wrote is fixed before anything is awaited: its write mark (write-marks.ts), or outside a tool call
   * the copy's clock now. A later write to the same copy, refused or never sent, does not change the verdict on it.
   */
  private async confirm(written: Y.Doc): Promise<void> {
    if (this.observe) throw new ToolError("an observer cannot write to the canvas");
    const own = writeMark(written) ?? ownClock(written, written.clientID);
    if (written === this.current.doc && !this.broken) {
      try { return await this.flush(); } catch (e) { if (!(e instanceof CanvasWriteRefused)) throw e; }
    }
    const reason = this.retired.get(written) ?? (written === this.current.doc ? this.broken?.reason ?? LOST : undefined);
    await this.ready();
    // a reloaded copy is a new Yjs client, so the old copy's id counts only what the server stored from it
    if (reason !== undefined && ownClock(this.current.doc, written.clientID) >= own) return;
    const cause = reason === undefined ? "the copy of the canvas it was made in is not this run's" : CAUSES[reason] ?? LOST_CAUSE;
    throw new CanvasWriteRefused(reason ?? "unknown copy", `the change did not reach the canvas: ${cause}; this run's copy of the canvas was reloaded, so look at the canvas again`);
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
