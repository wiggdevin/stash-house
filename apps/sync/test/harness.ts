import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { createDecoder, readVarString, readVarUint } from "lib0/decoding";
import WebSocket from "ws";
import * as Y from "yjs";
import { ensurePersonalOwner, getIdentityStore, mintSyncGrant, openIdentityStore, Store } from "@stash/data";
import { canvasDocName, createCanvasDoc } from "@stash/doc";
import { DEFAULT_ALLOWED_ORIGINS, type SyncServerHandle, type SyncServerOptions } from "../src/server";
import { loadDocState, openCanvasDb, type CanvasDb } from "../src/store";
import { fixtureGrant, startTestSync } from "./fixture";

export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const settled = (p: HocuspocusProvider) => p.isSynced && p.unsyncedChanges === 0;
export const setDefaultOrigins = () => { process.env.STASH_SYNC_ORIGINS = DEFAULT_ALLOWED_ORIGINS.join(","); };
export type Frame = { name: string; kind: number };
export type ConnectOpts = { doc?: Y.Doc; docName?: string; token?: string; query?: string; websocketProvider?: HocuspocusProviderWebsocket };

export async function until(cond: () => boolean, what = "condition", ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await pause(20); }
}

export function withCanvasDb<T>(dbOrPath: CanvasDb | string, fn: (db: CanvasDb) => T): T {
  const db = typeof dbOrPath === "string" ? openCanvasDb(dbOrPath) : dbOrPath;
  try { return fn(db); } finally { if (typeof dbOrPath === "string") db.close(); }
}

export const readRaw = (dbOrPath: CanvasDb | string, name: string) => withCanvasDb(dbOrPath, (db) => loadDocState(db, name));

export function readStoredDoc<T>(dbOrPath: CanvasDb | string, docName: string, fn: (doc: Y.Doc) => T): T {
  const state = readRaw(dbOrPath, docName), doc = createCanvasDoc();
  try { if (state) Y.applyUpdate(doc, state); return fn(doc); } finally { doc.destroy(); }
}

export function createHarness() {
  const cleanups: (() => unknown)[] = [];
  const track = (fn: () => unknown) => { cleanups.push(fn); };
  const cleanup = async () => { while (cleanups.length) await cleanups.pop()!(); };
  const tempDb = (prefix = "stash-sync-") => { const dir = mkdtempSync(join(tmpdir(), prefix)); track(() => rmSync(dir, { recursive: true, force: true })); return join(dir, "canvas.db"); };

  const start = async (opts: Partial<Omit<SyncServerOptions, "port">> = {}): Promise<SyncServerHandle> => {
    const identity = opts.identity ?? getIdentityStore();
    if (!opts.identity) ensurePersonalOwner(identity);
    const s = await startTestSync({ identity, dbPath: opts.dbPath ?? tempDb(), resolveItem: opts.resolveItem ?? ((id) => ({ id, kind: "image" })), ...opts });
    track(() => s.stop());
    return s;
  };

  const ws = (port: number, headers: Record<string, string>, frames?: Frame[]) => {
    class ObservedSocket extends WebSocket {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols, { headers });
        if (frames) this.on("message", (data) => { try { const d = createDecoder(new Uint8Array(data as Buffer)); frames.push({ name: readVarString(d).split("\0")[0]!, kind: readVarUint(d) }); } catch {} });
      }
    }
    const socket = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${port}`, WebSocketPolyfill: ObservedSocket });
    track(() => socket.destroy());
    return socket;
  };

  const connect = (port: number, canvasId: string, opts: ConnectOpts = {}) => {
    const doc = opts.doc ?? createCanvasDoc(), closes: string[] = [];
    let failed = false;
    const provider = new HocuspocusProvider({
      ...(opts.websocketProvider ? { websocketProvider: opts.websocketProvider } : { url: `ws://127.0.0.1:${port}${opts.query ?? ""}` }),
      name: opts.docName ?? canvasDocName("personal", canvasId),
      token: opts.token !== undefined ? opts.token : fixtureGrant(canvasId).token,
      document: doc, onAuthenticationFailed: () => { failed = true; }, onClose: ({ event }) => { closes.push(String(event.reason)); },
    });
    if (opts.websocketProvider) provider.attach();
    track(() => { provider.destroy(); if (!opts.doc) doc.destroy(); });
    return { provider, doc, failed: () => failed, closes };
  };

  const synced = async (port: number, canvasId: string, opts: ConnectOpts = {}, ms = 5000) => {
    const p = connect(port, canvasId, opts);
    await until(() => settled(p.provider), "initial sync", ms);
    return p;
  };

  return { track, cleanup, tempDb, start, ws, connect, synced };
}

export const liveDoc = (s: SyncServerHandle, name: string) => s.hocuspocus.documents.get(name) as unknown as Y.Doc;
export const sv = (d: Y.Doc) => Y.encodeStateVector(d);
export const cloneDoc = (d: Y.Doc) => { const c = createCanvasDoc(); Y.applyUpdate(c, Y.encodeStateAsUpdate(d)); return c; };
export const art = (d: Y.Doc, id: string) =>
  (d.getMap("artboards").get(id) as Y.Map<unknown> | undefined)?.toJSON() as Record<string, unknown> | undefined;
export const sec = (d: Y.Doc, id: string) =>
  (d.getMap("sections").get(id) as Y.Map<unknown> | undefined)?.toJSON() as Record<string, unknown> | undefined;
export const width = (d: Y.Doc, id: string) => (d.getMap("sections").get(id) as Y.Map<unknown> | undefined)?.get("width");
export const box = (d: Y.Doc, id: string) => {
  const g = sec(d, id);
  return g ? { left: g.left, top: g.top, width: g.width, height: g.height } : null;
};
export const clockOf = (d: Y.Doc, client: number) => Y.decodeStateVector(sv(d)).get(client) ?? 0;
export function holds(doc: Y.Doc, of: Y.Doc): boolean {
  const have = Y.decodeStateVector(sv(doc));
  for (const [c, clock] of Y.decodeStateVector(sv(of))) if ((have.get(c) ?? 0) < clock) return false;
  return true;
}
export function planWrite(canvas: Y.Doc, write: (d: Y.Doc) => void, clientID?: number) {
  const copy = createCanvasDoc();
  if (clientID !== undefined) copy.clientID = clientID;
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(canvas));
  const base = Y.snapshot(copy), out: Uint8Array[] = [];
  copy.on("update", (u: Uint8Array) => out.push(u));
  write(copy);
  return { base, update: Y.mergeUpdates(out), planned: copy };
}

export function seedGoogleIdentity(
  track: (fn: () => unknown) => void,
  opts: { users?: string[]; workspaces?: string[]; canvases?: string[]; subdocs?: [string, string, string][] } = {},
) {
  const identity = openIdentityStore(":memory:"), db = identity.db, now = Date.now();
  track(() => db.close());
  const users = opts.users ?? ["A", "B"], workspaces = opts.workspaces ?? ["W1", "W2"], canvases = opts.canvases ?? ["same", "other", "deleted"];
  for (const u of users) {
    db.prepare("INSERT INTO users(id,created_at) VALUES (?,?)").run(u, now);
    db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,NULL)").run("session-" + u, u, u + "@example.test", createHash("sha256").update(randomBytes(32)).digest("hex"), now, now, now + 600_000);
  }
  const owner = users.includes("B") ? "B" : users[0]!;
  for (const w of workspaces) {
    db.prepare("INSERT INTO workspaces VALUES (?,?,?)").run(w, w, now);
    db.prepare("INSERT INTO workspace_members VALUES (?,?,'owner','active',?,?)").run(w, owner, now, now);
    const store = new Store({ workspaceId: w, userId: owner }, db);
    for (const c of canvases) store.registerCanvas(c, c);
  }
  if (users.includes("A") && owner !== "A") db.prepare("INSERT INTO workspace_members VALUES ('W1','A','member','active',?,?)").run(now, now);
  for (const [w, c, g] of opts.subdocs ?? []) db.prepare("INSERT INTO canvas_subdocs VALUES (?,?,?)").run(w, c, g);
  const grant = (user: string, w: string, canvasId: string, at = Date.now()) =>
    mintSyncGrant(identity, { workspaceId: w, userId: user, canvasId, sessionId: "session-" + user, purpose: "browser", jobId: null }, "google", at);
  return { identity, db, grant };
}
