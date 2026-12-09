/**
 * Server-side canvas peer (owner: Agent-A). The web server and the sync server are separate processes, so the job
 * runner writes placeholders and results as a Hocuspocus client: open `project:<canvasId>` on the sync URL
 * (STASH_SYNC_URL, else NEXT_PUBLIC_STASH_SYNC_URL, else ws://127.0.0.1:5331), wait for onSynced, run @stash/doc
 * agent ops inside `fn`, wait until the server acknowledges (no unsynced changes), disconnect.
 * Same pattern as src/canvas/place-on-canvas.ts; packages/agent/src has its own copy for the MCP server (web never
 * imports @stash/agent and next.config.ts stays untouched). Node's global WebSocket sends no Origin header, which the
 * sync server's origin check lets through.
 */
import { HocuspocusProvider } from "@hocuspocus/provider";
import { CANVAS_ID_PATTERN } from "@stash/schema";
import { canvasDocName, createCanvasDoc } from "@stash/doc";
import type * as Y from "yjs";

const DEFAULT_SYNC_URL = "ws://127.0.0.1:5331";

/** The sync server's URL; a non-loopback setting is ignored (canvas state never goes to another host). */
export function serverSyncUrl(settings: Record<string, string | undefined> = process.env): string {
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

export async function withCanvasPeer<T>(canvasId: string, fn: (doc: Y.Doc) => T, opts: { timeoutMs?: number; syncUrl?: string } = {}): Promise<T> {
  if (!CANVAS_ID_PATTERN.test(canvasId)) throw new CanvasPeerError("bad canvas id");
  const deadline = Date.now() + (opts.timeoutMs ?? 10_000);
  const left = () => Math.max(0, deadline - Date.now());
  const doc = createCanvasDoc();
  let provider: HocuspocusProvider | null = null;
  try {
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        provider = new HocuspocusProvider({
          url: opts.syncUrl ?? serverSyncUrl(),
          name: canvasDocName(canvasId),
          document: doc,
          onSynced: ({ state }) => state && resolve(),
          onAuthenticationFailed: () => reject(new CanvasPeerError("the sync server refused the canvas")),
        });
      }),
      left(),
      "the sync server did not answer",
    );
    const p = provider as unknown as HocuspocusProvider;
    const out = fn(doc);
    let check = () => {};
    try {
      await withTimeout(
        new Promise<void>((resolve) => {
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
