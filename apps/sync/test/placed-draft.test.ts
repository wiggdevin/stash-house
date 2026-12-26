import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { UPDATE_REFUSED_REASON, addLayer, canvasDocName, createFrame, ops } from "@stash/doc";
import { buildUserItem, ensurePersonalOwner, getIdentityStore, isDraft, Store } from "@stash/data";
import type { MediaRef } from "@stash/schema";
import { createHarness, pause, readStoredDoc, setDefaultOrigins, settled, until } from "./harness";

// A made picture that is not in the library yet (a draft) is saved to it once the update that puts it on a canvas is
// stored, in append(), whoever sends the update. The server reads the real store here (no resolveItem of the test's own).
// Its library is empty, so nothing here needs a private one.
setDefaultOrigins();
const h = createHarness(), library = mkdtempSync(join(tmpdir(), "stash-placed-draft-"));
beforeAll(() => {
  writeFileSync(join(library, "library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [] }));
  vi.stubEnv("STASH_DATA_HOME", library);
});
afterAll(() => { vi.unstubAllEnvs(); rmSync(library, { recursive: true, force: true }); });
afterEach(async () => { vi.restoreAllMocks(); await h.cleanup(); });
const U = "local-user" as const, size = { width: 64, height: 48 };
const store = () => { const identity = getIdentityStore(); return new Store(ensurePersonalOwner(identity), identity.db); };
const mediaOf = (id: string) => (store().getItem(id)!.payload as { media: MediaRef }).media;

let n = 0;
function draft(): string {
  const item = buildUserItem({ kind: "image", title: `Draft ${++n}`, payload: { media: { root: "store", path: `uploads/draft-${n}.png` }, ...size } } as never);
  store().putItem({ ...item, provenance: { ...item.provenance, generation: {
    jobId: `g_${String(n).padStart(32, "0")}`, mode: "generate", provider: "mock", model: "test", prompt: "a red chair", sourceItemIds: [],
    canvasId: null, frameId: null, ...size, draft: true,
  } } } as never);
  return item.id;
}
const state = (id: string) => ({ draft: isDraft(store(), id), listed: store().listItems().some((i) => i.id === id) });
const DRAFT = { draft: true, listed: false }, KEPT = { draft: false, listed: true };
async function open(canvasId: string) {
  const s = await h.start({ resolveItem: undefined }), name = canvasDocName("personal", canvasId), p = await h.synced(s.port, canvasId);
  const stored = () => until(() => settled(p.provider), "the update to be stored");
  const onCanvas = (itemId: string) => readStoredDoc(s.db, name, (d) => JSON.stringify(d.getMap("artboards").toJSON()).includes(itemId));
  return { ...p, stored, onCanvas };
}

describe("a draft that is put on a canvas", { timeout: 40_000 }, () => {
  it("is saved to the library as an item and as a layer, and one left alone is not", async () => {
    const c = await open("draft-placed"), [item, layer, other] = [draft(), draft(), draft()];
    expect([item, layer, other].map(state)).toEqual([DRAFT, DRAFT, DRAFT]);
    ops.placeItem(c.doc, { itemId: item, itemKind: "image", x: 0, y: 0 }, U);
    const frameId = createFrame(c.doc, { makeType: "ad", presetId: "ad-square", x: 900, y: 0 }, U);
    addLayer(c.doc, { frameId, ...size, itemId: layer, itemKind: "image", part: null, media: mediaOf(layer), mediaKind: "image" } as never, U);
    await c.stored();
    expect([item, layer, other].map(c.onCanvas)).toEqual([true, true, false]);
    expect([item, layer, other].map(state)).toEqual([KEPT, KEPT, DRAFT]);
  });

  it("stays out of the library when the update that places it is refused", async () => {
    const c = await open("draft-refused"), id = draft();
    c.doc.transact(() => {
      ops.placeItem(c.doc, { itemId: id, itemKind: "image", x: 0, y: 0 }, U);
      ops.placeItem(c.doc, { itemId: "u_not_there", itemKind: "image", x: 400, y: 0 }, U);
    }, U);
    await until(() => c.closes.length > 0, "the refusal");
    c.provider.destroy();
    expect(c.closes[0]).toBe(UPDATE_REFUSED_REASON);
    await pause(200);
    expect([c.onCanvas(id), state(id)]).toEqual([false, DRAFT]);
  });

  it("is saved with every other draft of the same update", async () => {
    const c = await open("drafts-together"), ids = [draft(), draft(), draft()];
    c.doc.transact(() => ids.forEach((itemId, i) => ops.placeItem(c.doc, { itemId, itemKind: "image", x: i * 400, y: 0 }, U)), U);
    await c.stored();
    expect(ids.map(state)).toEqual([KEPT, KEPT, KEPT]);
  });

  // ROLLBACK ends the whole transaction it runs in, as a full disk does: the update must not be stored in that one.
  it.each(["ABORT", "ROLLBACK"])("is still placed when it cannot be saved (%s), and keeps its Save button", async (how) => {
    const c = await open(`draft-unsaved-${how.toLowerCase()}`), id = draft(), db = getIdentityStore().db, warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    db.exec(`CREATE TRIGGER no_keep BEFORE UPDATE ON items BEGIN SELECT RAISE(${how}, 'the store is full'); END`);
    db.exec(`CREATE TRIGGER no_keep_insert BEFORE INSERT ON items BEGIN SELECT RAISE(${how}, 'the store is full'); END`);
    try {
      ops.placeItem(c.doc, { itemId: id, itemKind: "image", x: 0, y: 0 }, U);
      await c.stored();
    } finally { db.exec("DROP TRIGGER no_keep; DROP TRIGGER no_keep_insert"); }
    expect([c.closes, c.onCanvas(id), state(id)]).toEqual([[], true, DRAFT]);
    expect(warn).toHaveBeenCalledTimes(1);
    // The canvas goes on: the next draft is placed and saved.
    const next = draft();
    ops.placeItem(c.doc, { itemId: next, itemKind: "image", x: 400, y: 0 }, U);
    await c.stored();
    expect([c.closes, state(next)]).toEqual([[], KEPT]);
  });
});
