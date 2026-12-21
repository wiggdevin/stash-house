// @vitest-environment node
import { UPDATE_REFUSED_REASON, createFrame, frameChildren, LOCAL, listItemNodes, ops } from "@stash/doc";
import type { StashItem } from "@stash/schema";
import type * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalMedia } from "@/app/(library)/(browse)/new/_lib/draft";
import { ingestFiles, placeDropped } from "@/canvas/file-drop";
import { connectPeer, drainCleanups, settled, startTempSync, until, type CleanupList } from "./sync-helpers";

const uploads = await import("@/app/api/uploads/route");
const items = await import("@/app/api/items/route");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const MP4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76]);

const cleanups: CleanupList = [];
const routeCalls: string[] = [];
const read = async (file: File): Promise<LocalMedia> =>
  file.type.startsWith("video/")
    ? { file, previewUrl: "blob:v", kind: "video", width: 640, height: 360, durationS: 2, poster: { file: new File([PNG], "poster.jpg", { type: "image/png" }), previewUrl: "blob:p" } }
    : { file, previewUrl: "blob:i", kind: "image", width: 1, height: 1, durationS: null, poster: null };

beforeEach(() => {
  routeCalls.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    routeCalls.push(`${init.method} ${url}`);
    const req = new Request("http://127.0.0.1" + url, init);
    if (url === "/api/uploads") return uploads.POST(req);
    if (url === "/api/items") return items.POST(req);
    return new Response("{}", { status: 404 });
  }));
});
afterEach(async () => { await drainCleanups(cleanups); vi.unstubAllGlobals(); });

describe("file drop against a real sync server (N1a)", { timeout: 60000 }, () => {
  it("creates each item before placing, syncs cards and frame layers, and refuses uncreated items", async () => {
    const s = await startTempSync(cleanups, "stash-n1a-sync-");
    const { saveDraft } = await import("@/app/(library)/(browse)/new/_lib/client");

    const a = connectPeer(cleanups, s.port, "n1a-sync"), b = connectPeer(cleanups, s.port, "n1a-sync");
    await until(() => settled(a.provider) && settled(b.provider), "initial sync");
    const { created, failed } = await ingestFiles([new File([PNG], "Moodboard shot.png", { type: "image/png" }), new File([MP4], "clip.mp4", { type: "video/mp4" })], { read, save: saveDraft });
    expect(failed).toEqual([]);
    expect(created.map((i) => i.kind)).toEqual(["image", "video"]);
    expect(created[0]!.title).toBe("Moodboard shot");
    expect(routeCalls).toEqual(["POST /api/uploads", "POST /api/items", "POST /api/uploads", "POST /api/uploads", "POST /api/items"]);
    expect((created[1]!.payload as { poster: { path: string } | null }).poster?.path).toMatch(/^uploads\/u_[0-9a-f]{32}\.png$/);

    expect(placeDropped(a.doc, created, { at: { x: 0, y: 0 }, frameId: null }).ids).toHaveLength(2);
    await until(() => settled(a.provider) && listItemNodes(b.doc).length === 2, "drop seen at B");
    expect(a.closed).toEqual([]);
    const agree = (d: Y.Doc) => listItemNodes(d).map((n) => [n.id, n.itemId, n.itemKind, n.left, n.top]).sort();
    expect(agree(b.doc)).toEqual(agree(a.doc));

    const fa = connectPeer(cleanups, s.port, "n1a-frame"), fb = connectPeer(cleanups, s.port, "n1a-frame");
    await until(() => settled(fa.provider) && settled(fb.provider), "frame sync");
    const frame = createFrame(fa.doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const { created: fc } = await ingestFiles([new File([PNG], "a.png", { type: "image/png" })], { read, save: saveDraft });
    expect(placeDropped(fa.doc, fc, { at: { x: 0, y: 0 }, frameId: frame }).intoFrame).toBe(true);
    await until(() => settled(fa.provider) && frameChildren(fb.doc, frame).length === 1, "layer at B");
    expect(fa.closed).toEqual([]);
    const layer = frameChildren(fb.doc, frame)[0]!;
    expect(layer.type === "layer" && layer.itemId).toBe(fc[0]!.id);

    const ea = connectPeer(cleanups, s.port, "n1a-early"), eb = connectPeer(cleanups, s.port, "n1a-early");
    await until(() => settled(ea.provider) && settled(eb.provider), "early sync");
    ops.placeItem(ea.doc, { itemId: ("u-not-created-yet" as unknown as StashItem["id"]), itemKind: "image", x: 0, y: 0, cache: { title: "early" } }, LOCAL);
    await until(() => ea.closed.length > 0, "refusal at A");
    // The client acts on the close reason alone (useCanvasDoc); connectPeer records "<code> <reason>".
    expect(ea.closed.map((c) => c.replace(/^\d+ /, ""))).toEqual([UPDATE_REFUSED_REASON]);
    await new Promise((r) => setTimeout(r, 300));
    expect(listItemNodes(eb.doc)).toHaveLength(0);
  });
});
