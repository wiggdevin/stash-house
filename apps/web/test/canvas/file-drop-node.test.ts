// @vitest-environment node
import { createCanvasDoc, createUndoManager, LOCAL, listItemNodes, updateProblem } from "@stash/doc";
import { ensurePersonalOwner, getIdentityStore, getStore } from "@stash/data";
import { ItemMutationResponseSchema, UploadResponseSchema, WORLD_LIMIT, type StashItem } from "@stash/schema";
import { NextRequest } from "next/server";
import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalMedia } from "@/app/(library)/(browse)/new/_lib/draft";
import { saveDraft } from "@/app/(library)/(browse)/new/_lib/client";
import { DROP_GAP, READ_BACK_MS, dropNotice, ingestFiles, placeDropped, planRow, recheckCreated, splitDroppedFiles } from "@/canvas/file-drop";
import { remoteRouteAllowed } from "@/lib/auth/remote-routes";
import { proxy } from "@/proxy";

const uploads = await import("@/app/api/uploads/route");
const items = await import("@/app/api/items/route");
const itemRoute = await import("@/app/api/items/[id]/route");
const openStore = () => getStore(ensurePersonalOwner(getIdentityStore()));
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const png = (name: string, type = "image/png") => new File([PNG], name, { type });
const read = async (file: File): Promise<LocalMedia> => {
  const narrow = /narrow/.test(file.name);
  return { file, previewUrl: "blob:i", kind: "image", width: narrow ? 400 : 2000, height: narrow ? 2000 : 400, durationS: null, poster: null };
};
const calls: string[] = [];

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url}`);
    const req = new Request("http://127.0.0.1" + url, init);
    if (url === "/api/uploads") return uploads.POST(req);
    if (url === "/api/items") return items.POST(req);
    return new Response("{}", { status: 404 });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const noLibrary = process.env.STASH_CI_NO_LIBRARY === "1";

describe("file-drop data & read-back", () => {
  it.skipIf(noLibrary)("rechecks created items before placement so deleted ones fail and valid ones pass sync", async () => {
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
    const fresh = await recheckCreated(batch, async (id) => {
      const res = await itemRoute.GET(new Request(`http://127.0.0.1/api/items/${encodeURIComponent(id)}`), { params: Promise.resolve({ id }) });
      if (res.status === 404) return null;
      return ((await res.json()) as { item: StashItem }).item;
    });
    expect(fresh.failed.map((f) => f.name)).toEqual(["first.png"]);
    expect(fresh.created.map((i) => i.title)).toEqual(["second"]);
    const before = createCanvasDoc(), after = createCanvasDoc();
    Y.applyUpdate(after, Y.encodeStateAsUpdate(before));
    expect(placeDropped(after, fresh.created, { at: { x: 0, y: 0 }, frameId: null }).ids).toHaveLength(1);
    expect(updateProblem(before, Y.encodeStateAsUpdate(after, Y.encodeStateVector(before)), { resolveItem: (id) => openStore().getItem(id) })).toBeNull();
  });

  it("handles read-back errors, concurrency limit, timeout and abort", async () => {
    const batch = await ingestFiles([png("flaky.png")], { read, save: saveDraft });
    const errOut = await recheckCreated(batch, async () => { throw new Error("GET /api/items/x failed: 503"); });
    expect(errOut.created).toEqual([]);
    expect(errOut.failed).toEqual([{ name: "flaky.png", reason: expect.stringContaining("503") }]);

    const batchOf = (n: number) => ({ created: Array.from({ length: n }, (_, i) => ({ id: `i-${i}`, title: `t-${i}` }) as StashItem), names: Array.from({ length: n }, (_, i) => `f-${i}.png`) });
    let live = 0, most = 0;
    const conc = await recheckCreated(batchOf(14), async (id) => {
      most = Math.max(most, ++live);
      await new Promise((r) => setTimeout(r, 20 - Number(id.slice(2))));
      live--;
      return { id, title: `fresh ${id}` } as StashItem;
    });
    expect(most).toBe(6);
    expect(conc.names).toEqual(batchOf(14).names);

    const signals: AbortSignal[] = [];
    const timed = await recheckCreated(batchOf(3), (id, sig) => {
      signals.push(sig);
      return id === "i-1" ? new Promise<StashItem>(() => {}) : Promise.resolve({ id, title: id } as StashItem);
    }, { timeoutMs: 30 });
    expect(timed.names).toEqual(["f-0.png", "f-2.png"]);
    expect(timed.failed).toEqual([{ name: "f-1.png", reason: "timed out reading it back" }]);
    expect(signals[1]!.aborted).toBe(true);
    expect(READ_BACK_MS).toBe(10_000);

    const stop = new AbortController();
    const pending = recheckCreated(batchOf(8), () => new Promise<StashItem>(() => {}), { signal: stop.signal });
    stop.abort();
    const aborted = await pending;
    expect(aborted.created).toEqual([]);
    expect(aborted.failed.map((f) => f.name)).toEqual(batchOf(8).names);
  });

  it("handles missing browser MIME types and mixed-width rows inside WORLD_LIMIT", async () => {
    for (const type of ["", "application/octet-stream"]) {
      calls.length = 0;
      const file = png("browser-unknown.png", type);
      expect(splitDroppedFiles([{ file, directory: false }])).toEqual({ ok: [file], refused: [] });
      const b = await ingestFiles([file], { read: async (f) => (f.type === "image/png" ? read(f) : Promise.reject(new Error(`type ${f.type}`))), save: saveDraft });
      expect(b.failed).toEqual([]);
      expect(b.created.map((i) => i.kind)).toEqual(["image"]);
      expect(calls).toEqual(["POST /api/uploads", "POST /api/items"]);
    }
    expect(splitDroppedFiles([{ file: png("notes.txt", ""), directory: false }, { file: png("archive", ""), directory: false }])).toEqual({ ok: [], refused: ["notes.txt", "archive"] });

    const { created } = await ingestFiles([png("wide-1.png"), png("narrow-2.png"), png("wide-3.png")], { read, save: saveDraft });
    const boxes = (doc: ReturnType<typeof createCanvasDoc>) => listItemNodes(doc).sort((a, b) => a.left - b.left).map((n) => ({ itemId: n.itemId, orderIndex: n.orderIndex, l: n.left - n.width / 2, r: n.left + n.width / 2, t: n.top - n.height / 2, b: n.top + n.height / 2, cx: n.left, cy: n.top }));
    const gaps = (b: ReturnType<typeof boxes>) => b.slice(1).map((x, i) => x.l - b[i]!.r);

    const doc = createCanvasDoc(), undo = createUndoManager(doc, LOCAL);
    placeDropped(doc, created, { at: { x: 100, y: 50 }, frameId: null });
    const b = boxes(doc);
    expect(b.map((x) => x.r - x.l)).toEqual([320, 64, 320]);
    expect(gaps(b)).toEqual([DROP_GAP, DROP_GAP]);
    expect([b[0]!.cx, b[0]!.cy]).toEqual([100, 50]);
    expect(b.map((x) => x.itemId)).toEqual(created.map((i) => i.id));
    undo.undo();
    expect(listItemNodes(doc)).toEqual([]);

    for (const [x, y] of [[WORLD_LIMIT, WORLD_LIMIT], [-WORLD_LIMIT, -WORLD_LIMIT]] as const) {
      const d = createCanvasDoc();
      let updates = 0;
      d.on("update", () => updates++);
      const r = placeDropped(d, created, { at: { x, y }, frameId: null });
      expect(r.ids).toHaveLength(3);
      expect(updates).toBe(1);
      const bx = boxes(d);
      for (const box of bx) expect(box.l >= -WORLD_LIMIT && box.r <= WORLD_LIMIT && box.t >= -WORLD_LIMIT && box.b <= WORLD_LIMIT).toBe(true);
      expect(gaps(bx)).toEqual([DROP_GAP, DROP_GAP]);
    }

    const plan = planRow({ x: 0, y: 0 }, Array.from({ length: 7 }, () => ({ width: 320, height: 64 })), 1000);
    const kept = plan.filter((p) => p !== null);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(7);
    expect(plan.slice(kept.length).every((p) => p === null)).toBe(true);
  });

  it("refuses a picture that is too large to convert at once, and names the limit it is over", () => {
    const sized = (name: string, type: string, mb: number, over = 0) => { const file = png(name, type); Object.defineProperty(file, "size", { value: mb * 1024 * 1024 + over }); return file; };
    const split = (...files: File[]) => { const { ok, refused } = splitDroppedFiles(files.map((file) => ({ file, directory: false }))); return { ok: ok.map((f) => f.name), refused }; };
    expect(split(sized("a.heic", "", 150), sized("b.tif", "image/tiff", 100, 1), sized("c.bmp", "image/bmp", 100), sized("d.png", "image/png", 150), sized("e.png", "image/png", 200, 1)))
      .toEqual({ ok: ["c.bmp", "d.png"], refused: ["a.heic", "b.tif", "e.png"] });
    expect(dropNotice(["a.heic"], [])).toMatch(/not added a\.heic \(.*up to 200 MB, and heic, tiff and bmp files up to 100 MB\)/);
  });

  it("allows remote-origin upload & create and refuses foreign origins", async () => {
    const host = "stash.example.test:5692", origin = "https://" + host, upstream = "http://127.0.0.1:5694";
    for (const [k, v] of Object.entries({ STASH_AUTH_MODE: "open", STASH_OPEN_REMOTE_ORIGIN: origin, STASH_OPEN_REMOTE_SYNC_HOST: "stash.example.test:5693", STASH_WEB_PORT: "5694", STASH_SYNC_URL: "ws://127.0.0.1:9" })) vi.stubEnv(k, v);
    const remote = (path: string, body: BodyInit, json: boolean, from = origin) => new NextRequest(upstream + path, {
      method: "POST", body, headers: { host, origin: from, "sec-fetch-site": from === origin ? "same-origin" : "cross-site", ...(json ? { "content-type": "application/json" } : {}) },
    });
    const form = () => { const f = new FormData(); f.set("file", new Blob([PNG], { type: "image/png" }), "dropped.png"); return f; };
    expect(remoteRouteAllowed("/api/uploads", "POST")).toBe(true);
    expect(remoteRouteAllowed("/api/items", "POST")).toBe(true);
    expect(proxy(remote("/api/uploads", form(), false)).status).toBe(200);
    const up = await uploads.POST(remote("/api/uploads", form(), false));
    expect(up.status).toBe(201);
    const media = UploadResponseSchema.parse(await up.json()).media;
    const body = JSON.stringify({ kind: "image", title: "dropped", summary: null, tags: [], owned: false, boardId: null, payload: { media, width: 1, height: 1 } });
    expect(proxy(remote("/api/items", body, true)).status).toBe(200);
    const made = await items.POST(remote("/api/items", body, true));
    expect(made.status).toBe(201);
    expect(ItemMutationResponseSchema.parse(await made.json()).item.kind).toBe("image");

    const other = "https://other.example.test";
    expect(proxy(remote("/api/uploads", form(), false, other)).status).toBe(403);
    expect((await uploads.POST(remote("/api/uploads", form(), false, other))).status).toBe(403);
  });
});
