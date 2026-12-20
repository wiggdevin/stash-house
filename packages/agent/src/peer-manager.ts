import { CANVAS_ID_PATTERN } from "@stash/schema";
import type * as Y from "yjs";
import type { AgentMcpConfig } from "./config";
import { ToolError } from "./errors";
import { CanvasPeer, fetchOpenPeerGrant, fetchRunPeerGrant, freshGrantToken } from "./peer";

export interface CanvasHandle {
  readonly canvasId: string;
  /** The current copy of the canvas: a reload after a refused write replaces it. */
  readonly doc: Y.Doc;
  readonly workspaceId: string;
  /** With `written`, confirms that exact copy (CanvasPeer.flush). */
  flush(written?: Y.Doc): Promise<void>;
  ready(): Promise<void>;
  /** The current copy once it holds everything the sync server holds (CanvasPeer.latest); without, ready(). */
  latest?(): Promise<Y.Doc>;
  live(): boolean;
  close(): void;
}

export interface CanvasPeerManagerOptions {
  config: Pick<AgentMcpConfig, "api" | "sync" | "agentName" | "mode">;
  api: (path: string, init?: RequestInit) => Promise<Response>;
  initialPeer?: CanvasHandle | null;
  openPeer?: (canvasId: string) => Promise<CanvasHandle>;
  timeoutMs?: number;
}

export class CanvasPeerManager {
  private readonly peers = new Map<string, CanvasHandle>();
  private readonly opening = new Map<string, Promise<CanvasHandle>>();
  private closed = false;

  constructor(private readonly opts: CanvasPeerManagerOptions) {
    if (opts.initialPeer) this.peers.set(opts.initialPeer.canvasId, opts.initialPeer);
  }

  get(canvasId: string): CanvasHandle | undefined {
    return this.peers.get(canvasId);
  }

  has(canvasId: string): boolean {
    return this.peers.has(canvasId);
  }

  openCanvasIds(): string[] {
    return [...this.peers.keys()];
  }

  async open(canvasId: string): Promise<CanvasHandle> {
    if (this.closed) throw new ToolError("canvas peer manager is closed");
    if (!CANVAS_ID_PATTERN.test(canvasId)) throw new ToolError(`invalid canvasId ${JSON.stringify(canvasId)}`);

    const existing = this.peers.get(canvasId);
    if (existing) {
      if (existing.live()) return existing;
      try {
        await existing.ready();
        return existing;
      } catch {
        this.peers.delete(canvasId);
        try { existing.close(); } catch { /* ignore */ }
      }
    }

    const inflight = this.opening.get(canvasId);
    if (inflight) return inflight;

    const promise = this.connect(canvasId).then(
      (peer) => {
        this.opening.delete(canvasId);
        if (this.closed) {
          try { peer.close(); } catch { /* ignore */ }
          throw new ToolError("canvas peer manager is closed");
        }
        this.peers.set(canvasId, peer);
        return peer;
      },
      (err) => {
        this.opening.delete(canvasId);
        throw err instanceof ToolError ? err : new ToolError(err instanceof Error ? err.message.slice(0, 500) : `could not open canvas ${canvasId}`);
      },
    );
    this.opening.set(canvasId, promise);
    return promise;
  }

  private async connect(canvasId: string): Promise<CanvasHandle> {
    if (this.opts.openPeer) return this.opts.openPeer(canvasId);
    const fetchGrant = () =>
      this.opts.config.mode === "google"
        ? fetchRunPeerGrant(this.opts.api, canvasId)
        : fetchOpenPeerGrant(this.opts.config.api, canvasId);
    const first = await fetchGrant();
    return CanvasPeer.open({
      url: this.opts.config.sync,
      canvasId,
      documentName: first.documentName,
      token: freshGrantToken(first, fetchGrant),
      agentName: this.opts.config.agentName,
      ...(this.opts.timeoutMs !== undefined ? { timeoutMs: this.opts.timeoutMs } : {}),
    });
  }

  async withCanvas<T>(
    canvasId: string,
    fn: (canvas: { canvasId: string; doc: Y.Doc; workspaceId: string; flush: (written?: Y.Doc) => Promise<void>; ready: () => Promise<void>; current: () => Y.Doc; latest: () => Promise<Y.Doc> }) => Promise<T> | T,
  ): Promise<T> {
    const peer = await this.open(canvasId);
    await peer.ready();
    const doc = peer.doc;
    return fn({
      canvasId: peer.canvasId,
      doc,
      workspaceId: peer.workspaceId,
      // the copy given here is the one confirmed, unless the caller names the copy it wrote to
      flush: (written?: Y.Doc) => peer.flush(written ?? doc),
      ready: () => peer.ready(),
      current: () => peer.doc,
      latest: async () => (peer.latest ? peer.latest() : (await peer.ready(), peer.doc)),
    });
  }

  async flushAll(): Promise<void> {
    await Promise.allSettled([...this.peers.values()].map((p) => p.flush()));
  }

  async closeCanvas(canvasId: string): Promise<void> {
    const peer = this.peers.get(canvasId);
    if (!peer) return;
    this.peers.delete(canvasId);
    await peer.flush().catch(() => {});
    try { peer.close(); } catch { /* ignore */ }
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    const all = [...this.peers.values()];
    this.peers.clear();
    await Promise.allSettled(all.map((p) => p.flush()));
    for (const p of all) {
      try { p.close(); } catch { /* ignore */ }
    }
  }
}
