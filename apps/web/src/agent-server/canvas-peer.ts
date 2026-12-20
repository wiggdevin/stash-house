import { HocuspocusProvider } from "@hocuspocus/provider";
import { ensurePersonalOwner, getIdentityStore, liveAgentRun, mintSyncGrant } from "@stash/data";
import {
  canvasDocName, createCanvasDoc, EXACT_PARAM, EXACT_REFUSED_CODE, exactBaseMessage, type EXACT_RESTORES, parseDocumentName, readExactConfirmed,
  RESTORE_REFUSED_REASON, snapshotBefore, STALE_REMOVAL_REASON,
} from "@stash/doc";
import type { StoreScope } from "@stash/schema";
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

/** The exact-writer modes this peer may ask for: agent undo's restores (@stash/doc's exact-writes, lane 2's server check). */
export type SyncExactMode = typeof EXACT_RESTORES;
const exactUrl = (url: string, exact: SyncExactMode) => `${url}${url.includes("?") ? "&" : "?"}${EXACT_PARAM}=${exact}`;
/** Whether a transaction wrote anything (a new clock or a deletion). */
const wrote = (tr: Y.Transaction) =>
  tr.deleteSet.clients.size > 0 || [...tr.afterState].some(([client, clock]) => (tr.beforeState.get(client) ?? 0) !== clock);

/** Whether a close is the sync server refusing an exact write: its close message carries code 1000 and the reason. */
const refusedClose = (event?: { code?: number; reason?: string }) =>
  event?.code === EXACT_REFUSED_CODE || event?.reason === RESTORE_REFUSED_REASON || event?.reason === STALE_REMOVAL_REASON;

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => (t = setTimeout(() => reject(new CanvasPeerError(message)), ms)))]).finally(() => clearTimeout(t));
}

/**
 * Opens the canvas as a sync peer, runs `fn` on the synced document in one synchronous turn, and resolves once the
 * server confirmed every write `fn` made. With `exact` the connection uses the sync server's exact-write protocol
 * (@stash/doc's exact-writes): each write `fn` makes is preceded by the state it was made on, and the server refuses
 * one made on an older canvas than it holds (for restores: a node restored or removed again since, or a frame or
 * group it goes back into changed), closing the connection and storing nothing. That rejects here like a lost
 * connection (CanvasPeerError): the write was not delivered. The server must also confirm the mode before the peer is
 * synced (exactConfirmedMessage, sent before its sync step 2 reply): one that does not (main's ignores the parameter)
 * would take the write as an ordinary one, so `fn` never runs and this rejects with nothing written. The confirmation
 * holds for the connection it came on: a socket that closes and reconnects before the peer is synced must be
 * confirmed again. A refusal reaches the provider as a close message with code 1000 and the server's reason (Canvas
 * restore refused, Canvas removal refused), so it is told apart by that reason, or by the refusal code.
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
  // always arrives right before the write it describes: the document as it was right before the write, deletions
  // included (snapshotBefore). Updates the provider received are not this peer's writes.
  const base = (tr: Y.Transaction) => {
    const p = provider as HocuspocusProvider | null;
    if (p && tr.origin !== p && wrote(tr)) p.sendStateless(exactBaseMessage(snapshotBefore(tr)));
  };
  if (opts.exact) doc.on("beforeObserverCalls", base);
  let confirmed = false;
  try {
    await withTimeout(new Promise<void>((resolve, reject) => {
      provider = new HocuspocusProvider({
        url: opts.exact ? exactUrl(url, opts.exact) : url, name: documentName, token: opts.token, document: doc,
        onStateless: ({ payload }) => { if (opts.exact && readExactConfirmed(payload) === opts.exact) confirmed = true; },
        onSynced: ({ state }) => {
          if (!state) return;
          if (opts.exact && !confirmed) reject(new CanvasPeerError(`the sync server did not confirm exact ${opts.exact}, so it may not check them; nothing was written`));
          else resolve();
        },
        onAuthenticationFailed: () => reject(new CanvasPeerError("the sync server refused the canvas")),
        onClose: ({ event }) => {
          confirmed = false;
          if (event.reason) reject(new CanvasPeerError("canvas connection closed"));
        },
      });
    }), left(), "the sync server did not answer");
    const p = provider as unknown as HocuspocusProvider, out = fn(doc);
    let check = () => {}, closed = (_: { event?: { code?: number; reason?: string } }) => {};
    try {
      await withTimeout(new Promise<void>((resolve, reject) => {
        closed = ({ event } = {}) => reject(new CanvasPeerError(opts.exact && refusedClose(event)
          ? `the sync server refused the write: the canvas changed since it was made (${event?.reason || "refused"})`
          : "canvas connection closed before acknowledgement"));
        p.on("close", closed); p.on("authenticationFailed", closed);
        check = () => { if (!p.hasUnsyncedChanges) resolve(); };
        p.on("unsyncedChanges", check); check();
      }), left(), "the sync server did not confirm the write");
    } finally { p.off("unsyncedChanges", check); p.off("close", closed); p.off("authenticationFailed", closed); }
    return out;
  } finally {
    doc.off("beforeObserverCalls", base);
    const p = provider as HocuspocusProvider | null;
    // The socket closes first, so destroying the provider sends nothing more (its close message stays queued): a
    // caller that releases its grant as soon as this returns (agent undo) never has a late message refused for it.
    p?.disconnect();
    p?.destroy(); doc.destroy();
  }
}
