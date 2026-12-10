// @vitest-environment node
/**
 * N1a fix batch 1 (review GPT-6.2 Sol B1, B5, W2) against the real upload, item and item-read route handlers and the
 * shared update validator the sync server uses. Isolated store from the test setup; no server, no browser.
 */
import { createCanvasDoc, createUndoManager, LOCAL, listItemNodes, updateProblem } from "@stash/doc";
import { ensurePersonalOwner, getIdentityStore, getStore } from "@stash/data";
import { WORLD_LIMIT, type StashItem } from "@stash/schema";
import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalMedia } from "@/app/(library)/(browse)/new/_lib/draft";
import { saveDraft } from "@/app/(library)/(browse)/new/_lib/client";
import { DROP_GAP, READ_BACK_MS, ingestFiles, placeDropped, planRow, recheckCreated, splitDroppedFiles } from "@/canvas/file-drop";

const uploads = await import("@/app/api/uploads/route");
const items = await import("@/app/api/items/route");
const itemRoute = await import("@/app/api/items/[id]/route");
const openStore = () => getStore(ensurePersonalOwner(getIdentityStore()));

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4,
  0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

const calls: string[] = [];
beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url}`);
      const req = new Request("http://127.0.0.1" + url, init);
      if (url === "/api/uploads") return uploads.POST(req);
      if (url === "/api/items") return items.POST(req);
      return new Response("{}", { status: 404 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

/** readLocalMedia stand-in (no DOM here): "narrow" files are tall, so a row can mix card widths (320 and 64). */
const read = async (file: File): Promise<LocalMedia> => {
  const narrow = /narrow/.test(file.name);
  return { file, previewUrl: "blob:i", kind: "image", width: narrow ? 400 : 2000, height: narrow ? 2000 : 400, durationS: null, poster: null };
};
/** The real GET /api/items/:id: null when it answers 404. */
const readItem = async (id: string): Promise<StashItem | null> => {
  const res = await itemRoute.GET(new Request(`http://127.0.0.1/api/items/${encodeURIComponent(id)}`), { params: Promise.resolve({ id }) });
  if (res.status === 404) return null;
  expect(res.status).toBe(200);
  return ((await res.json()) as { item: StashItem }).item;
};
const png = (name: string, type = "image/png") => new File([PNG], name, { type });

// CI has no library data, and GET /api/items/:id loads the library before it looks at user items.
const noLibrary = process.env.STASH_CI_NO_LIBRARY === "1";

describe("B1: the created items are read again before placement", () => {
  it.skipIf(noLibrary)("an item deleted after its create is named as failed; the rest place as an update the sync server accepts", async () => {
    let firstId = "";
    const batch = await ingestFiles([png("first.png"), png("second.png")], {
      read,
      save: async (...args) => {
        if (args[1].title === "second") expect(openStore().deleteItem(firstId)).not.toBeNull();
        const item = await saveDraft(...args);
        firstId ||= item.id;
        return item;
      },
    });
    expect(batch.failed).toEqual([]);
    expect(batch.names).toEqual(["first.png", "second.png"]);
    const fresh = await recheckCreated(batch, readItem);
    expect(fresh.failed.map((f) => f.name)).toEqual(["first.png"]);
    expect(fresh.created.map((i) => i.title)).toEqual(["second"]);
    const before = createCanvasDoc();
    const after = createCanvasDoc();
    Y.applyUpdate(after, Y.encodeStateAsUpdate(before));
    expect(placeDropped(after, fresh.created, { at: { x: 0, y: 0 }, frameId: null }).ids).toHaveLength(1);
    const change = Y.encodeStateAsUpdate(after, Y.encodeStateVector(before));
    expect(updateProblem(before, change, { resolveItem: (id) => openStore().getItem(id) })).toBeNull();
  });

  it("a read that fails (not a 404) names the file and does not place it", async () => {
    const batch = await ingestFiles([png("flaky.png")], { read, save: saveDraft });
    const fresh = await recheckCreated(batch, async () => {
      throw new Error("GET /api/items/x failed: 503");
    });
    expect(fresh.created).toEqual([]);
    expect(fresh.failed).toEqual([{ name: "flaky.png", reason: expect.stringContaining("503") }]);
  });
});

describe("B5: a supported file with no browser type", () => {
  it.each(["", "application/octet-stream"])("type %j: kept by the client, sniffed and created by the real routes", async (type) => {
    const file = png("browser-unknown.png", type);
    const split = splitDroppedFiles([{ file, directory: false }]);
    expect(split.refused).toEqual([]);
    expect(split.ok).toEqual([file]);
    const batch = await ingestFiles(split.ok, { read: async (f) => (f.type === "image/png" ? read(f) : Promise.reject(new Error(`type ${f.type}`))), save: saveDraft });
    expect(batch.failed).toEqual([]);
    expect(batch.created.map((i) => i.kind)).toEqual(["image"]);
    expect(calls).toEqual(["POST /api/uploads", "POST /api/items"]);
  });

  it("other files without a type are still turned away by name", () => {
    const split = splitDroppedFiles([{ file: png("notes.txt", ""), directory: false }, { file: png("archive", ""), directory: false }]);
    expect(split.ok).toEqual([]);
    expect(split.refused).toEqual(["notes.txt", "archive"]);
  });
});

describe("W2: a row of mixed widths, kept inside the world bound", () => {
  /** Rendered boxes (CanvasNode: node.left - width/2), in row order. */
  const boxes = (doc: ReturnType<typeof createCanvasDoc>) =>
    listItemNodes(doc)
      .sort((a, b) => a.left - b.left)
      .map((n) => ({ itemId: n.itemId, orderIndex: n.orderIndex, l: n.left - n.width / 2, r: n.left + n.width / 2, t: n.top - n.height / 2, b: n.top + n.height / 2, cx: n.left, cy: n.top }));
  const gaps = (b: ReturnType<typeof boxes>) => b.slice(1).map((x, i) => x.l - b[i]!.r);

  it("wide, narrow, wide: even rendered gaps, the first card centred on the drop point, drop and order-index order, one undo", async () => {
    const { created } = await ingestFiles([png("wide-1.png"), png("narrow-2.png"), png("wide-3.png")], { read, save: saveDraft });
    const doc = createCanvasDoc();
    const undo = createUndoManager(doc, LOCAL);
    placeDropped(doc, created, { at: { x: 100, y: 50 }, frameId: null });
    const b = boxes(doc);
    expect(b.map((x) => x.r - x.l)).toEqual([320, 64, 320]);
    expect(gaps(b)).toEqual([DROP_GAP, DROP_GAP]);
    expect([b[0]!.cx, b[0]!.cy]).toEqual([100, 50]);
    expect(b.map((x) => x.itemId)).toEqual(created.map((i) => i.id));
    expect([...b].sort((x, y) => (x.orderIndex < y.orderIndex ? -1 : 1)).map((x) => x.itemId)).toEqual(created.map((i) => i.id));
    undo.undo();
    expect(listItemNodes(doc)).toEqual([]);
  });

  it.each([
    ["the positive", WORLD_LIMIT, WORLD_LIMIT],
    ["the negative", -WORLD_LIMIT, -WORLD_LIMIT],
  ])("at %s world bound: every rendered edge inside ±WORLD_LIMIT, gaps kept, one transaction", async (_, x, y) => {
    const { created } = await ingestFiles([png("wide-a.png"), png("narrow-b.png"), png("wide-c.png")], { read, save: saveDraft });
    const doc = createCanvasDoc();
    let updates = 0;
    doc.on("update", () => updates++);
    const r = placeDropped(doc, created, { at: { x, y }, frameId: null });
    expect(r.ids).toHaveLength(3);
    expect(r.skipped).toEqual([]);
    expect(updates).toBe(1);
    const b = boxes(doc);
    for (const box of b) {
      expect(box.l).toBeGreaterThanOrEqual(-WORLD_LIMIT);
      expect(box.r).toBeLessThanOrEqual(WORLD_LIMIT);
      expect(box.t).toBeGreaterThanOrEqual(-WORLD_LIMIT);
      expect(box.b).toBeLessThanOrEqual(WORLD_LIMIT);
    }
    expect(gaps(b)).toEqual([DROP_GAP, DROP_GAP]);
  });

  it("a row wider than the whole bound keeps the cards that fit and leaves the rest out (planRow, small bound)", () => {
    // Cards are at most 320 wide, so only a row of tens of thousands of files needs this; a small bound shows it.
    const plan = planRow({ x: 0, y: 0 }, Array.from({ length: 7 }, () => ({ width: 320, height: 64 })), 1000);
    const kept = plan.filter((p) => p !== null);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(7);
    expect(plan.slice(kept.length).every((p) => p === null)).toBe(true);
    for (const p of kept) expect(p!.x - 160 >= -1000 && p!.x + 160 <= 1000).toBe(true);
  });
});

describe("fix 2: read-back is bounded", () => {
  const batchOf = (n: number) => ({ created: Array.from({ length: n }, (_, i) => ({ id: `i-${i}`, title: `t-${i}` }) as StashItem), names: Array.from({ length: n }, (_, i) => `f-${i}.png`) });

  it("at most six reads at once, results in drop order whatever order the reads end in", async () => {
    let live = 0;
    let most = 0;
    const read = async (id: string) => {
      most = Math.max(most, ++live);
      await new Promise((r) => setTimeout(r, 20 - Number(id.slice(2))));
      live--;
      return { id, title: `fresh ${id}` } as StashItem;
    };
    const out = await recheckCreated(batchOf(14), read);
    expect(most).toBe(6);
    expect(out.names).toEqual(batchOf(14).names);
    expect(out.created.map((i) => i.id)).toEqual(batchOf(14).created.map((i) => i.id));
  });

  it("a read past its deadline names its file; the others go on; its signal is aborted", async () => {
    const signals: AbortSignal[] = [];
    const read = (id: string, signal: AbortSignal) => {
      signals.push(signal);
      // This one ignores its signal: the deadline must still end it.
      return id === "i-1" ? new Promise<StashItem>(() => {}) : Promise.resolve({ id, title: id } as StashItem);
    };
    const out = await recheckCreated(batchOf(3), read, { timeoutMs: 30 });
    expect(out.names).toEqual(["f-0.png", "f-2.png"]);
    expect(out.failed).toEqual([{ name: "f-1.png", reason: "timed out reading it back" }]);
    expect(signals[1]!.aborted).toBe(true);
    expect(READ_BACK_MS).toBe(10_000);
  });

  it("stopping the drop ends every read at once, even reads that ignore their signal", async () => {
    const stop = new AbortController();
    const pending = recheckCreated(batchOf(8), () => new Promise<StashItem>(() => {}), { signal: stop.signal });
    stop.abort();
    const out = await pending;
    expect(out.created).toEqual([]);
    expect(out.failed.map((f) => f.name)).toEqual(batchOf(8).names);
  });
});
