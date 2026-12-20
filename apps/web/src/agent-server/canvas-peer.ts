import { HocuspocusProvider } from "@hocuspocus/provider";
import { ensurePersonalOwner, getIdentityStore, liveAgentRun, mintSyncGrant } from "@stash/data";
import { canvasDocName, createCanvasDoc, parseDocumentName } from "@stash/doc";
import type { StoreScope } from "@stash/schema";
import { encodeStateVector } from "yjs";
import type * as Y from "yjs";

const DEFAULT_SYNC_URL = "ws://127.0.0.1:5331";
export class CanvasPeerError extends Error {}

export function serverSyncUrl(settings: Record<string, string | undefined> = process.env): string {
  if (settings.STASH_AUTH_MODE === "google" || settings.STASH_OPEN_REMOTE_ORIGIN !== undefined || settings.STASH_OPEN_REMOTE_SYNC_HOST !== undefined) {
    const raw = settings.STASH_SYNC_URL, port = /^ws:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(raw ?? "")?.[1];
    if (!port || Number(port) > 65535) throw new CanvasPeerError("explicit loopback sync URL required");
    return raw!;
  }
  const raw = settings.STASH_SYNC_URL || settings.NEXT_PUBLIC_STASH_SYNC_URL || DEFAULT_SYNC_URL;
  try { const u = new URL(raw); if ((u.protocol === "ws:" || u.protocol === "wss:") && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) && !u.username && !u.password) return raw; } catch {}
  console.warn("[agent] STASH_SYNC_URL is not a loopback ws URL; using the default");
  return DEFAULT_SYNC_URL;
}

function peerGrant(scope: { workspaceId: string; userId: string; sessionId: string | null }, canvasId: string, purpose: "browser" | "run" | "job", mode: "open" | "google", jobId: string | null, err: string) {
  const grant = mintSyncGrant(getIdentityStore(), { ...scope, canvasId, purpose, jobId }, mode);
  if (!grant) throw new CanvasPeerError(err);
  return { ...grant, documentName: canvasDocName(scope.workspaceId, canvasId) };
}

export function openCanvasPeerGrant(canvasId: string) {
  if (process.env.STASH_AUTH_MODE !== "open") throw new CanvasPeerError("explicit authorized job grant required");
  return peerGrant({ ...ensurePersonalOwner(getIdentityStore()), sessionId: null }, canvasId, "browser", "open", null, "canvas grant refused");
}
export function runCanvasPeerGrant(runId: string, canvasId: string) {
  const actor = liveAgentRun(getIdentityStore(), runId);
  if (!actor || actor.canvasId !== canvasId) throw new CanvasPeerError("canvas grant refused");
  return peerGrant(actor, canvasId, "run", "google", null, "canvas grant refused");
}
/**
 * A browser grant for a signed-in person's own live session, the same authority /api/canvases/[canvasId]/sync-grant
 * gives their tab: mintSyncGrant checks the session, the active membership and the canvas. Used by agent undo after
 * the run has ended; it never carries a run's authority.
 */
export function sessionCanvasPeerGrant(scope: { workspaceId: string; userId: string; sessionId: string }, canvasId: string) {
  if (process.env.STASH_AUTH_MODE !== "google") throw new CanvasPeerError("session canvas grants are for Google mode");
  return peerGrant(scope, canvasId, "browser", "google", null, "canvas grant refused");
}
export function openJobCanvasPeerGrant(scope: StoreScope, canvasId: string, jobId: string) {
  if (process.env.STASH_AUTH_MODE !== "open") throw new CanvasPeerError("generation canvas peer is fenced");
  return peerGrant({ ...scope, sessionId: null }, canvasId, "job", "open", jobId, "canvas job grant refused");
}

/**
 * The sync server's exact-writer protocol (apps/sync/src/server.ts). A peer that connects with SYNC_EXACT_PARAM asks the
 * server to check each of its writes against the canvas state it was made on: the state vector it sends, as a
 * stateless message, right before every write (syncExactBase). "restores" is agent undo's: the server refuses a
 * restore whose nodes, or the frames and groups they go back into, changed since that state (another peer restored
 * and removed a node again, or moved its frame), closing the connection (SYNC_EXACT_REFUSED) and storing nothing.
 * Kept equal to apps/sync's own strings by convention, as packages/agent's peer does for removals.
 */
export const SYNC_EXACT_PARAM = "stash_exact", SYNC_EXACT_RESTORES = "restores", SYNC_EXACT_BASE_PREFIX = "stash_exact_base:", SYNC_EXACT_REFUSED = 4409;
export type SyncExactMode = typeof SYNC_EXACT_RESTORES;
export const syncExactBase = (stateVector: Uint8Array): string => SYNC_EXACT_BASE_PREFIX + Buffer.from(stateVector).toString("base64");
const exactUrl = (url: string, exact: SyncExactMode) => `${url}${url.includes("?") ? "&" : "?"}${SYNC_EXACT_PARAM}=${exact}`;
/** Whether a transaction wrote anything (a new clock or a deletion). */
const wrote = (tr: Y.Transaction) =>
  tr.deleteSet.clients.size > 0 || [...tr.afterState].some(([client, clock]) => (tr.beforeState.get(client) ?? 0) !== clock);

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => (t = setTimeout(() => reject(new CanvasPeerError(message)), ms)))]).finally(() => clearTimeout(t));
}

/**
 * Opens the canvas as a sync peer, runs `fn` on the synced document in one synchronous turn, and resolves once the
 * server confirmed every write `fn` made. With `exact` the connection uses the server's exact-writer protocol (above):
 * each write `fn` makes is preceded by the state it was made on, and a write the server refuses rejects like a lost
 * connection (CanvasPeerError), with nothing stored.
 */
export async function withCanvasPeer<T>(
  documentName: string, fn: (doc: Y.Doc) => T, opts: { token?: string; timeoutMs?: number; syncUrl?: string; exact?: SyncExactMode } = {},
): Promise<T> {
  const identity = parseDocumentName(documentName);
  if (!identity || !opts.token || identity.subdocGuid !== null) throw new CanvasPeerError("explicit canvas grant and full document name required");
  const deadline = Date.now() + (opts.timeoutMs ?? 10_000), left = () => Math.max(0, deadline - Date.now()), doc = createCanvasDoc();
  const url = opts.syncUrl ?? serverSyncUrl();
  let provider: HocuspocusProvider | null = null;
  // Sent before the provider's own update handler runs (Yjs emits beforeObserverCalls before update), so the base
  // always arrives right before the write it describes. Updates the provider received are not this peer's writes.
  const base = (tr: Y.Transaction) => {
    const p = provider as HocuspocusProvider | null;
    if (p && tr.origin !== p && wrote(tr)) p.sendStateless(syncExactBase(encodeStateVector(tr.beforeState)));
  };
  if (opts.exact) doc.on("beforeObserverCalls", base);
  try {
    await withTimeout(new Promise<void>((resolve, reject) => {
      provider = new HocuspocusProvider({
        url: opts.exact ? exactUrl(url, opts.exact) : url, name: documentName, token: opts.token, document: doc,
        onSynced: ({ state }) => state && resolve(), onAuthenticationFailed: () => reject(new CanvasPeerError("the sync server refused the canvas")),
        onClose: ({ event }) => { if (event.reason) reject(new CanvasPeerError("canvas connection closed")); },
      });
    }), left(), "the sync server did not answer");
    const p = provider as unknown as HocuspocusProvider, out = fn(doc);
    let check = () => {}, closed = (_: { event?: { code?: number; reason?: string } }) => {};
    try {
      await withTimeout(new Promise<void>((resolve, reject) => {
        closed = ({ event } = {}) => reject(new CanvasPeerError(opts.exact && event?.code === SYNC_EXACT_REFUSED
          ? `the sync server refused the write: the canvas changed since it was made (${event.reason || "refused"})`
          : "canvas connection closed before acknowledgement"));
        p.on("close", closed); p.on("authenticationFailed", closed);
        check = () => { if (!p.hasUnsyncedChanges) resolve(); };
        p.on("unsyncedChanges", check); check();
      }), left(), "the sync server did not confirm the write");
    } finally { p.off("unsyncedChanges", check); p.off("close", closed); p.off("authenticationFailed", closed); }
    return out;
  } finally { doc.off("beforeObserverCalls", base); (provider as HocuspocusProvider | null)?.destroy(); doc.destroy(); }
}
