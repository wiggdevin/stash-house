import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CANVAS_UPDATE_SCHEMA, ensurePersonalOwner, mintSyncGrant, openIdentityStore, Store } from "@stash/data";
import { addCard, canvasDocName, LOCAL, parseDocumentName } from "@stash/doc";
import { appendUpdate, compactDoc, loadDocState, loadDocStateWithSeq, openCanvasDb } from "../src/store";
import { createHarness, pause, readStoredDoc, settled, setDefaultOrigins, until } from "./harness";

const h = createHarness();
const temps: string[] = [];
const tempDir = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); temps.push(d); return d; };
afterEach(async () => {
  await h.cleanup();
  vi.unstubAllEnvs();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("sync audit regressions", () => {
  it("A2-1: compactDoc with throughSeq preserves concurrent updates appended after snapshot", () => {
    const dir = tempDir("stash-sync-a21-");
    const file = join(dir, "canvas.db");
    const init = new DatabaseSync(file);
    init.exec(CANVAS_UPDATE_SCHEMA);
    init.close();
    const db = openCanvasDb(file);
    try {
      const name = canvasDocName("personal", "compact-race");
      const id = parseDocumentName(name)!;
      const d1 = new Y.Doc();
      d1.getMap("artboards").set("a", 1);
      appendUpdate(db, id, Y.encodeStateAsUpdate(d1));
      const d2 = new Y.Doc();
      d2.getMap("artboards").set("b", 2);
      appendUpdate(db, id, Y.encodeStateAsUpdate(d2));

      const snap = loadDocStateWithSeq(db, name)!;
      expect(snap.maxSeq).toBe(2);

      const d3 = new Y.Doc();
      d3.getMap("artboards").set("c", 3);
      appendUpdate(db, id, Y.encodeStateAsUpdate(d3));

      compactDoc(db, id, snap.state, snap.maxSeq);

      const merged = loadDocState(db, name)!;
      const out = new Y.Doc();
      Y.applyUpdate(out, merged);
      expect(out.getMap("artboards").toJSON()).toEqual({ a: 1, b: 2, c: 3 });
      d1.destroy(); d2.destroy(); d3.destroy(); out.destroy();
    } finally {
      db.close();
    }
  });

  it("A2-5: soft-deleting a canvas while connected does not fail sync server shutdown", async () => {
    setDefaultOrigins();
    const dir = tempDir("stash-sync-a25-");
    vi.stubEnv("STASH_STORE_MEDIA", join(dir, "store"));
    const identity = openIdentityStore(join(dir, "store.db"));
    const scope = ensurePersonalOwner(identity);
    const store = new Store(scope, identity.db);
    store.registerCanvas("soft-del", "Soft Del");
    const server = await h.start({ mode: "open", identity, dbPath: join(dir, "canvas.db") });
    try {
      const token = mintSyncGrant(identity, { ...scope, canvasId: "soft-del", purpose: "browser", sessionId: null, jobId: null }, "open")!.token;
      const { doc, provider } = h.connect(server.port, "soft-del", { token });
      await until(() => settled(provider), "synced");
      const id1 = addCard(doc, { cardKind: "note", x: 0, y: 0, title: "Before" }, LOCAL);
      await until(() => settled(provider), "before delete");
      store.deleteCanvas("soft-del");
      const id2 = addCard(doc, { cardKind: "note", x: 200, y: 0, title: "After" }, LOCAL);
      await pause(80);
      await expect(server.stop()).resolves.toBeUndefined();
      expect(readStoredDoc(join(dir, "canvas.db"), canvasDocName("personal", "soft-del"), (d) => d.getMap("artboards").has(id1))).toBe(true);
      expect(readStoredDoc(join(dir, "canvas.db"), canvasDocName("personal", "soft-del"), (d) => d.getMap("artboards").has(id2))).toBe(false);
    } finally {
      identity.db.close();
    }
  });
});
