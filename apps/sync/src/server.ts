/**
 * Hocuspocus sync server (owner: builder C). Runs as its own process, never inside Next.
 * Persists each `project:<id>` doc as Yjs updates in SQLite (node:sqlite) at canvasDbPath().
 * Port of morphic-studio-clone/server/src/sync.ts without the generation watcher.
 */
import { Server, type Hocuspocus } from "@hocuspocus/server";
import * as Y from "yjs";
import { initDoc, updateProblem, type LayerSourceItem } from "@stash/doc";
import type { StoreScope } from "@stash/schema";
import { resolveItem as defaultResolveItem } from "./items";
import { appendUpdate, compactDoc, loadDocState, openCanvasDb, type CanvasDb } from "./store";

export interface SyncServerOptions {
  scope: StoreScope;
  port: number;
  dbPath: string;
  /** Bind address. Loopback by default. */
  address?: string;
  /** Page origins allowed to open a socket; defaults to allowedOrigins() (STASH_SYNC_ORIGINS). */
  allowedOrigins?: string[];
  /** Finds the item behind a layer so the gate can check the layer's media against it. Defaults to the library and user store. */
  resolveItem?: (itemId: string) => LayerSourceItem | null;
}

export interface SyncServerHandle {
  port: number;
  stop(): Promise<void>;
  /** The live Hocuspocus instance (server-side peers use withDoc). */
  hocuspocus: Hocuspocus;
  db: CanvasDb;
}

/** Canvas doc `project:<canvasId>`, or a canvas-owned text body `project:<canvasId>:doc:<guid>`. */
export const DOC_NAME_RE = /^project:[A-Za-z0-9_-]{1,128}(?::doc:[A-Za-z0-9-]{8,64})?$/;
const CANVAS_DOC_RE = /^project:[A-Za-z0-9_-]{1,128}$/;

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
  if (origin == null || origin === "") return true;
  if (origin.includes("@")) return false;
  try {
    const u = new URL(origin);
    return allowed.includes(`${u.protocol}//${u.host}`.toLowerCase());
  } catch {
    return false;
  }
}

/** The Host header must name a loopback host (blocks DNS-rebinding pages). A missing Host passes (non-HTTP peers). */
export function hostAllowed(host: string | null | undefined): boolean {
  if (host == null || host === "") return true;
  if (host.includes("@")) return false;
  try {
    const name = new URL(`ws://${host}`).hostname.toLowerCase();
    return name === "127.0.0.1" || name === "localhost" || name === "[::1]" || name === "::1";
  } catch {
    return false;
  }
}

export async function startSyncServer(opts: SyncServerOptions): Promise<SyncServerHandle> {
  const db = openCanvasDb(opts.dbPath);
  const origins = opts.allowedOrigins ?? allowedOrigins();
  const resolveItem = opts.resolveItem ?? ((id: string)=>defaultResolveItem(opts.scope,id));
  const server = new Server({
    port: opts.port,
    address: opts.address ?? "127.0.0.1",
    quiet: true,
    stopOnSignals: false,
    debounce: 300,
    maxDebounce: 2000,
    // ws refuses frames over this size before they are buffered whole.
    websocketOptions: { maxPayload: MAX_MESSAGE_BYTES + 64 * 1024 },
    async onConnect({ documentName, requestHeaders }) {
      if (!originAllowed(requestHeaders.get("origin"), origins)) throw new Error("foreign origin refused");
      if (!hostAllowed(requestHeaders.get("host"))) throw new Error("foreign host refused");
      if (!DOC_NAME_RE.test(documentName)) throw new Error(`bad document name ${documentName}: use project:<canvasId>`);
    },
    async beforeHandleMessage({ update }) {
      if (update.byteLength > MAX_MESSAGE_BYTES) {
        throw Object.assign(new Error("sync message too large"), { code: 1009, reason: "Message Too Big" });
      }
    },
    async beforeSync({ type, payload, document, documentName }) {
      // SyncStep2 (1) and Update (2) carry a Yjs update. Check it on a scratch copy and refuse it (the socket closes,
      // nothing is applied or stored) when a node or section it touches no longer parses (REVIEW.md #2).
      if (type !== 1 && type !== 2) return;
      if (!CANVAS_DOC_RE.test(documentName)) return;
      const problem = updateProblem(document as unknown as Y.Doc, payload, { resolveItem });
      if (problem) {
        console.warn(`refused sync update for ${documentName}: ${problem}`);
        throw Object.assign(new Error(`invalid canvas update: ${problem}`), { code: 4400, reason: "Invalid canvas update" });
      }
    },
    async onLoadDocument({ document, documentName }) {
      const state = loadDocState(db, documentName);
      if (state) Y.applyUpdate(document as unknown as Y.Doc, state, "server");
      return undefined;
    },
    async afterLoadDocument({ document, documentName }) {
      // The server peer seeds meta once per canvas doc, through the ops layer, as origin "server".
      if (CANVAS_DOC_RE.test(documentName)) initDoc(document as unknown as Y.Doc, "server");
    },
    async onChange({ documentName, update }) {
      appendUpdate(db, documentName, update);
    },
    async onStoreDocument({ document, documentName }) {
      compactDoc(db, documentName, Y.encodeStateAsUpdate(document as unknown as Y.Doc));
    },
  });
  try {
    await server.listen();
  } catch (e) {
    db.close();
    throw e;
  }
  let stopped = false;
  return {
    port: server.address.port,
    hocuspocus: server.hocuspocus,
    db,
    async stop() {
      if (stopped) return;
      stopped = true;
      try {
        await server.destroy();
      } finally {
        db.close();
      }
    },
  };
}

/** Run `fn` against a live doc as a server-side peer. Writes inside must use @stash/doc ops with origin "server". */
export async function withDoc<T>(hocus: Hocuspocus, name: string, fn: (doc: Y.Doc) => Promise<T> | T): Promise<T> {
  const conn = await hocus.openDirectConnection(name, { server: true });
  try {
    return await fn(conn.document as unknown as Y.Doc);
  } finally {
    await conn.disconnect();
  }
}
