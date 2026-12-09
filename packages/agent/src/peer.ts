/**
 * The MCP server's membership of its one canvas doc (port of morphic-studio-clone agent/src/session.ts, trimmed):
 * a Hocuspocus peer on `project:<canvasId>` with awareness (name, kind "agent"). Node's global WebSocket is used (no
 * `ws` package); it sends no Origin header, which the sync server's origin check lets through. `open` waits for
 * onSynced; `flush` waits until the server has acknowledged every local update.
 */
import { HocuspocusProvider } from "@hocuspocus/provider";
import { canvasDocName, createCanvasDoc } from "@stash/doc";
import type * as Y from "yjs";
import { ToolError } from "./errors";

type ProviderEvent = "synced" | "unsyncedChanges" | "authenticationFailed";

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
    readonly provider: HocuspocusProvider,
    private readonly timeoutMs: number,
  ) {}

  static async open(o: { url: string; canvasId: string; agentName: string; timeoutMs?: number }): Promise<CanvasPeer> {
    const timeoutMs = o.timeoutMs ?? 10_000;
    const doc = createCanvasDoc();
    let provider!: HocuspocusProvider;
    await new Promise<void>((resolve, reject) => {
      const fail = (e: Error) => {
        clearTimeout(t);
        provider?.destroy();
        doc.destroy();
        reject(e);
      };
      const t = setTimeout(() => fail(new Error(`could not sync canvas ${o.canvasId} within ${timeoutMs} ms; is the sync server running?`)), timeoutMs);
      provider = new HocuspocusProvider({
        url: o.url,
        name: canvasDocName(o.canvasId),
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
    return new CanvasPeer(o.canvasId, doc, provider, timeoutMs);
  }

  /** In sync with the server (again, after a reconnect). */
  ready(): Promise<void> {
    return waitFor(this.provider, ["synced"], () => this.provider.synced, this.timeoutMs, "lost the sync connection and it did not come back");
  }

  /** Every local update acknowledged by the server. */
  flush(): Promise<void> {
    return waitFor(this.provider, ["unsyncedChanges"], () => !this.provider.hasUnsyncedChanges, this.timeoutMs, "the sync server did not confirm the write");
  }

  close(): void {
    this.provider.destroy();
    this.doc.destroy();
  }
}
