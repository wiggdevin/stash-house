// @vitest-environment node
/**
 * N1a create before place, end to end: the /new client path (saveDraft) through the real upload and item routes,
 * then placeDropped on a provider of a real sync server that resolves items from the store (no stubbed resolver).
 * A second provider sees the same nodes, and a node placed before its item exists is refused.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { UPDATE_REFUSED_REASON, canvasDocName, createCanvasDoc, createFrame, frameChildren, LOCAL, listItemNodes, ops } from "@stash/doc";
import type { StashItem } from "@stash/schema";
import type * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureGrant, startTestSync } from "../../../sync/test/fixture";
import type { LocalMedia } from "@/app/(library)/(browse)/new/_lib/draft";
import { ingestFiles, placeDropped } from "@/canvas/file-drop";

const uploads = await import("@/app/api/uploads/route");
const items = await import("@/app/api/items/route");

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4,
  0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);
const MP4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76]);

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.unstubAllGlobals();
});

/** The browser's fetch, answered by the real route handlers (same store the sync server reads). */
const routeCalls: string[] = [];
beforeEach(() => {
  routeCalls.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      routeCalls.push(`${init.method} ${url}`);
      const req = new Request("http://127.0.0.1" + url, init);
      if (url === "/api/uploads") return uploads.POST(req);
      if (url === "/api/items") return items.POST(req);
      return new Response("{}", { status: 404 });
    }),
  );
});

/** readLocalMedia needs a DOM (image decode, a video frame): this stands in with what it would read. */
const read = async (file: File): Promise<LocalMedia> =>
  file.type.startsWith("video/")
    ? { file, previewUrl: "blob:v", kind: "video", width: 640, height: 360, durationS: 2, poster: { file: new File([PNG], "poster.jpg", { type: "image/png" }), previewUrl: "blob:p" } }
    : { file, previewUrl: "blob:i", kind: "image", width: 1, height: 1, durationS: null, poster: null };

async function until(cond: () => boolean, what: string, ms = 8000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function server() {
  const dir = mkdtempSync(join(tmpdir(), "stash-n1a-sync-"));
  // No resolveItem: the server reads items from the user store, as in production.
  const s = await startTestSync({ dbPath: join(dir, "canvas.db") });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => s.stop());
  return s;
}

function connect(port: number, canvasId: string) {
  const doc = createCanvasDoc();
  const closed: string[] = [];
  const provider = new HocuspocusProvider({ url: `ws://127.0.0.1:${port}`, name: canvasDocName("personal", canvasId), token: fixtureGrant(canvasId).token, document: doc });
  provider.on("close", ({ event }: { event: { reason: string } }) => closed.push(event.reason));
  cleanups.push(() => provider.destroy());
  return { doc, provider, closed };
}
const settled = (p: HocuspocusProvider) => p.isSynced && p.unsyncedChanges === 0;

describe("file drop against a real sync server (N1a)", { timeout: 60000 }, () => {
  it("creates each item before it places it; the node is accepted and both peers agree", async () => {
    const s = await server();
    const a = connect(s.port, "n1a-sync");
    const b = connect(s.port, "n1a-sync");
    await until(() => settled(a.provider) && settled(b.provider), "initial sync");

    const files = [new File([PNG], "Moodboard shot.png", { type: "image/png" }), new File([MP4], "clip.mp4", { type: "video/mp4" })];
    const { created, failed } = await ingestFiles(files, { read, save: (await import("@/app/(library)/(browse)/new/_lib/client")).saveDraft });
    expect(failed).toEqual([]);
    expect(created.map((i) => i.kind)).toEqual(["image", "video"]);
    expect(created[0]!.title).toBe("Moodboard shot");
    // Per file: upload(s), then the item, before the next file starts.
    expect(routeCalls).toEqual(["POST /api/uploads", "POST /api/items", "POST /api/uploads", "POST /api/uploads", "POST /api/items"]);
    expect((created[1]!.payload as { poster: { path: string } | null }).poster?.path).toMatch(/^uploads\/u_[0-9a-f]{32}\.png$/);

    const r = placeDropped(a.doc, created, { at: { x: 0, y: 0 }, frameId: null });
    expect(r.ids).toHaveLength(2);
    await until(() => settled(a.provider), "A's drop acknowledged");
    await until(() => listItemNodes(b.doc).length === 2, "drop seen at B");
    expect(a.closed).toEqual([]);
    const agree = (d: Y.Doc) => listItemNodes(d).map((n) => [n.id, n.itemId, n.itemKind, n.left, n.top]).sort();
    expect(agree(b.doc)).toEqual(agree(a.doc));
    expect(listItemNodes(b.doc).map((n) => n.itemId).sort()).toEqual(created.map((i) => i.id).sort());
  });

  it("a drop over a frame becomes a layer the server accepts", async () => {
    const s = await server();
    const a = connect(s.port, "n1a-frame");
    const b = connect(s.port, "n1a-frame");
    await until(() => settled(a.provider) && settled(b.provider), "initial sync");
    const frame = createFrame(a.doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const { created } = await ingestFiles([new File([PNG], "a.png", { type: "image/png" })], { read, save: (await import("@/app/(library)/(browse)/new/_lib/client")).saveDraft });
    const r = placeDropped(a.doc, created, { at: { x: 0, y: 0 }, frameId: frame });
    expect(r.intoFrame).toBe(true);
    await until(() => settled(a.provider) && frameChildren(b.doc, frame).length === 1, "layer at B");
    expect(a.closed).toEqual([]);
    const layer = frameChildren(b.doc, frame)[0]!;
    expect(layer.type === "layer" && layer.itemId).toBe(created[0]!.id);
  });

  it("control: a node written before its item exists is refused and the tab is closed", async () => {
    const s = await server();
    const a = connect(s.port, "n1a-early");
    const b = connect(s.port, "n1a-early");
    await until(() => settled(a.provider) && settled(b.provider), "initial sync");
    const fake = { id: "u-not-created-yet", kind: "image", title: "early", payload: {} } as unknown as StashItem;
    ops.placeItem(a.doc, { itemId: fake.id, itemKind: "image", x: 0, y: 0, cache: { title: "early" } }, LOCAL);
    await until(() => a.closed.length > 0, "refusal at A");
    expect(a.closed).toEqual([UPDATE_REFUSED_REASON]);
    await new Promise((r) => setTimeout(r, 300));
    expect(listItemNodes(b.doc)).toHaveLength(0);
  });
});
