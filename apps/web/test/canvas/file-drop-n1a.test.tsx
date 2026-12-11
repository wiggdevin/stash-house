/**
 * N1a: files dropped from the desktop onto the canvas. The /new client path runs for real (saveDraft: upload, then
 * POST /api/items) against a fetch that answers like the routes; only readLocalMedia (image decode, a video frame) is
 * stood in, as jsdom cannot decode media. Covers kinds, layout, notices, frames, late placement and the page guard.
 */
import { buildUserItem } from "@stash/data";
import { createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, ops, remove, setLocked } from "@stash/doc";
import { CreateItemInputSchema, type ItemSummary } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalMedia } from "@/app/(library)/(browse)/new/_lib/draft";
import { CanvasHost } from "@/canvas/CanvasHost";
import { STASH_ITEM_MIME } from "@/canvas/CanvasTray";
import { DROP_GAP, installFileDropGuard, planRow, splitDroppedFiles } from "@/canvas/file-drop";
import { summaryFromItem } from "@/canvas/summary";

vi.mock("@/app/(library)/(browse)/new/_lib/client", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/app/(library)/(browse)/new/_lib/client")>();
  const readLocalMedia = async (file: File): Promise<LocalMedia> => {
    if (file.type.startsWith("video/"))
      return { file, previewUrl: "blob:v", kind: "video", width: 640, height: 360, durationS: 3, poster: { file: new File(["p"], "poster.jpg", { type: "image/jpeg" }), previewUrl: "blob:p" } };
    if (file.type.startsWith("image/")) return { file, previewUrl: "blob:i", kind: "image", width: 800, height: 600, durationS: null, poster: null };
    throw new Error("Use a jpg, png, webp, gif, avif, mp4, webm or mov file.");
  };
  return { ...real, readLocalMedia };
});

const SIZE = { width: 1000, height: 800 };
const RECT = { left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) };

/** Route stand-in: uploads answer by the file's type (or fail by name); items are built as the server builds them and read back. */
let calls: string[] = [];
const made = new Map<string, ReturnType<typeof buildUserItem>>();
let gate: Promise<void> | null = null;
let failName: string | null = null;
let seq = 0;
const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "video/mp4": "mp4" };
function routes() {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/uploads") {
      const file = (init!.body as FormData).get("file") as File;
      calls.push(`upload ${file.name}`);
      if (gate) await gate;
      if (file.name === failName) return Response.json({ error: "only jpg, png, webp, gif, avif, mp4, webm and mov files" }, { status: 415 });
      const ext = EXT[file.type]!;
      const path = `uploads/u_${String(++seq).padStart(32, "0")}.${ext}`;
      return Response.json({ media: { root: "store", path }, kind: ext === "mp4" ? "video" : "image", bytes: file.size, mime: file.type }, { status: 201 });
    }
    if (url === "/api/items") {
      const input = CreateItemInputSchema.parse(JSON.parse(String(init!.body)));
      calls.push(`item ${input.title}`);
      const item = buildUserItem(input, { id: `u-${input.title}` });
      made.set(item.id, item);
      return Response.json({ item, saves: [] }, { status: 201 });
    }
    const one = /^\/api\/items\/([^/?]+)$/.exec(url);
    const item = one && made.get(decodeURIComponent(one[1]!));
    if (item) return Response.json({ item });
    return Response.json({ error: "not found" }, { status: 404 });
  });
}

beforeEach(() => {
  calls = [];
  made.clear();
  gate = null;
  failName = null;
  vi.stubGlobal("fetch", routes());
  // jsdom has no blob: URLs; the real releasePreview revokes them.
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

function renderHost(doc: Y.Doc = createCanvasDoc(), extra: Partial<Parameters<typeof CanvasHost>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (d: Y.Doc) => (
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={d} viewportSize={SIZE} initialViewport={{ x: 500, y: 400, zoom: 1 }} {...extra} />
    </QueryClientProvider>
  );
  const utils = render(tree(doc));
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => RECT;
  return { ...utils, doc, host, swap: (d: Y.Doc) => utils.rerender(tree(d)) };
}

const png = (name: string, size = 10) => new File(["x".repeat(size)], name, { type: "image/png" });
type FakeEntry = { file: File; directory?: boolean };
function transfer(entries: FakeEntry[], extra: { types?: string[]; data?: Record<string, string> } = {}) {
  return {
    types: extra.types ?? ["Files"],
    files: entries.map((e) => e.file),
    items: entries.map((e) => ({ kind: "file", type: e.file.type, getAsFile: () => e.file, webkitGetAsEntry: () => ({ isDirectory: !!e.directory }) })),
    getData: (t: string) => extra.data?.[t] ?? "",
    dropEffect: "none",
  };
}
/** A native drop event (jsdom has no DragEvent): returns whether the default was prevented. */
function drop(target: Element, dt: ReturnType<typeof transfer>, x = 500, y = 400, type = "drop") {
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
  Object.defineProperty(ev, "dataTransfer", { value: dt });
  act(() => void target.dispatchEvent(ev));
  return ev.defaultPrevented;
}
const nodes = (doc: Y.Doc) => ops.listItemNodes(doc);
const undoKey = (host: HTMLElement) => {
  host.focus();
  fireEvent.keyDown(host, { key: "z", metaKey: true });
};
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

describe("file drop onto the canvas (N1a)", () => {
  it("a single image: uploads, creates an image item, then places a card centred on the drop point", async () => {
    const { doc, host } = renderHost();
    expect(drop(host, transfer([{ file: png("Hero shot.png") }]), 700, 400)).toBe(true);
    // The uploading mark is local state only.
    expect(screen.getByTestId("canvas-file-uploading").textContent).toContain("1 file");
    await waitFor(() => expect(nodes(doc)).toHaveLength(1));
    expect(calls).toEqual(["upload Hero shot.png", "item Hero shot"]);
    const n = nodes(doc)[0]!;
    expect([n.itemId, n.itemKind, n.left, n.top]).toEqual(["u-Hero shot", "image", 200, 0]);
    expect(JSON.stringify(doc.toJSON())).not.toMatch(/uploading/i);
    expect(screen.queryByTestId("canvas-file-uploading")).toBeNull();
    expect(screen.queryByTestId("canvas-error")).toBeNull();
  });

  it("a single video: uploads the video and its poster, creates a video item, places a video card", async () => {
    const { doc, host } = renderHost();
    drop(host, transfer([{ file: new File(["v"], "clip.mp4", { type: "video/mp4" }) }]));
    await waitFor(() => expect(nodes(doc)).toHaveLength(1));
    expect(calls).toEqual(["upload clip.mp4", "upload poster.jpg", "item clip"]);
    expect(nodes(doc)[0]!.itemKind).toBe("video");
    expect(nodes(doc)[0]!.cache.cover).toMatch(/\/media\/store\/uploads\/u_\d+\.jpg$/);
  });

  it("several files: one at a time, cards in drop order in a row from the drop point, no overlap", async () => {
    const { doc, host } = renderHost();
    drop(host, transfer([{ file: png("a.png") }, { file: new File(["g"], "b.gif", { type: "image/gif" }) }, { file: png("c.png") }]), 500, 400);
    await waitFor(() => expect(nodes(doc)).toHaveLength(3));
    expect(calls).toEqual(["upload a.png", "item a", "upload b.gif", "item b", "upload c.png", "item c"]);
    const placed = nodes(doc).sort((p, q) => p.left - q.left);
    expect(placed.map((n) => n.itemId)).toEqual(["u-a", "u-b", "u-c"]);
    // GIF files become image items: the server creates no gif kind from an upload.
    expect(placed[1]!.itemKind).toBe("image");
    expect([placed[0]!.left, placed[0]!.top]).toEqual([0, 0]);
    for (let i = 1; i < placed.length; i++) {
      const p = placed[i - 1]!, q = placed[i]!;
      expect(q.left - q.width / 2).toBeCloseTo(p.left + p.width / 2 + DROP_GAP);
      expect(q.top).toBe(0);
    }
  });

  it("unsupported files: no request, one notice naming each (Markdown, font, PDF, folder, empty, over the cap)", () => {
    const { doc, host } = renderHost();
    const big = png("huge.png");
    Object.defineProperty(big, "size", { value: 200 * 1024 * 1024 + 1 });
    drop(
      host,
      transfer([
        { file: new File(["# hi"], "DESIGN.md", { type: "text/markdown" }) },
        { file: new File(["f"], "Inter.woff2", { type: "font/woff2" }) },
        { file: new File(["%PDF"], "brief.pdf", { type: "application/pdf" }) },
        { file: new File([""], "refs", { type: "" }), directory: true },
        { file: new File([""], "empty.png", { type: "image/png" }) },
        { file: big },
      ]),
    );
    expect(calls).toEqual([]);
    expect(nodes(doc)).toHaveLength(0);
    const notice = screen.getByTestId("canvas-error").textContent!;
    for (const name of ["DESIGN.md", "Inter.woff2", "brief.pdf", "refs", "empty.png", "huge.png"]) expect(notice).toContain(name);
    expect(notice).toContain("only jpg, png, webp, gif, avif, mp4, webm and mov files up to 200 MB");
  });

  it("partial failure: the failed and turned-away files are named, the placed ones stay", async () => {
    failName = "bad.png";
    const { doc, host } = renderHost();
    drop(host, transfer([{ file: png("ok1.png") }, { file: png("bad.png") }, { file: new File(["n"], "notes.md", { type: "text/markdown" }) }, { file: png("ok2.png") }]));
    await waitFor(() => expect(nodes(doc)).toHaveLength(2));
    expect(nodes(doc).map((n) => n.itemId).sort()).toEqual(["u-ok1", "u-ok2"]);
    const notice = screen.getByTestId("canvas-error").textContent!;
    expect(notice).toContain("notes.md");
    expect(notice).toMatch(/failed bad\.png \(Upload failed: only jpg/);
  });

  it("a drop over an unlocked frame becomes a layer of that frame (as a tray drop does)", async () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    const { host } = renderHost(doc, { initialViewport: { x: 600, y: 400, zoom: 0.5 } });
    drop(host, transfer([{ file: png("in.png") }]), 620, 420);
    await waitFor(() => expect(frameChildren(doc, frame)).toHaveLength(1));
    const layer = frameChildren(doc, frame)[0]!;
    expect(layer.type === "layer" && [layer.itemId, layer.mediaKind]).toEqual(["u-in", "image"]);
    expect(nodes(doc)).toHaveLength(0);
  });

  it("a frame locked at drop time takes nothing: a loose card lands at the drop point", async () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    setLocked(doc, [frame], true, LOCAL);
    const { host } = renderHost(doc, { initialViewport: { x: 600, y: 400, zoom: 0.5 } });
    drop(host, transfer([{ file: png("loose.png") }]), 620, 420);
    await waitFor(() => expect(nodes(doc)).toHaveLength(1));
    expect(frameChildren(doc, frame)).toHaveLength(0);
    expect([nodes(doc)[0]!.left, nodes(doc)[0]!.top]).toEqual([40, 40]);
  });

  it("a frame locked or deleted while the upload runs: loose card at the drop point instead", async () => {
    for (const change of ["lock", "delete"] as const) {
      let open!: () => void;
      gate = new Promise((r) => (open = r));
      const doc = createCanvasDoc();
      const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
      const { host, unmount } = renderHost(doc, { initialViewport: { x: 600, y: 400, zoom: 0.5 } });
      drop(host, transfer([{ file: png(`late-${change}.png`) }]), 620, 420);
      if (change === "lock") setLocked(doc, [frame], true, LOCAL);
      else remove(doc, [frame], LOCAL);
      await act(async () => open());
      await waitFor(() => expect(nodes(doc)).toHaveLength(1));
      expect([nodes(doc)[0]!.left, nodes(doc)[0]!.top]).toEqual([40, 40]);
      if (change === "lock") expect(frameChildren(doc, frame)).toHaveLength(0);
      else expect(getFrame(doc, frame)).toBeNull();
      unmount();
    }
  });

  it("a placement that arrives during a move is held and written when the move ends, as its own undo step", async () => {
    let open!: () => void;
    gate = new Promise((r) => (open = r));
    const doc = createCanvasDoc();
    const card = ops.placeItem(doc, { itemId: "fx-card", itemKind: "image", x: 0, y: 0, cache: { title: "card", width: 200, height: 200 } }, LOCAL);
    const { host } = renderHost(doc);
    drop(host, transfer([{ file: png("held.png") }]), 900, 100);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${card}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 560, clientY: 430, pointerId: 1, altKey: true });
    await act(async () => open());
    await flush();
    await flush();
    expect(calls).toContain("item held");
    expect(nodes(doc)).toHaveLength(1);
    fireEvent.pointerUp(host, { clientX: 560, clientY: 430, pointerId: 1, altKey: true });
    await flush();
    expect(nodes(doc)).toHaveLength(2);
    const moved = () => nodes(doc).find((n) => n.id === card)!;
    expect([moved().left, moved().top]).toEqual([60, 30]);
    // One undo removes the drop and leaves the move; the next undoes the move.
    undoKey(host);
    await waitFor(() => expect(nodes(doc)).toHaveLength(1));
    expect([moved().left, moved().top]).toEqual([60, 30]);
    undoKey(host);
    await waitFor(() => expect([moved().left, moved().top]).toEqual([0, 0]));
  });

  it.each(["resize", "group", "pinch"] as const)("a placement that arrives during a %s is held and written once when it ends, at the drop-time point", async (kind) => {
    let open!: () => void;
    gate = new Promise((r) => (open = r));
    const doc = createCanvasDoc();
    const a = ops.placeItem(doc, { itemId: "fx-a", itemKind: "image", x: -300, y: 0, width: 200, height: 200, cache: { title: "a" } }, LOCAL);
    const b = ops.placeItem(doc, { itemId: "fx-b", itemKind: "image", x: -50, y: 0, width: 200, height: 200, cache: { title: "b" } }, LOCAL);
    const { host } = renderHost(doc);
    const click = (id: string, shiftKey = false) => {
      fireEvent.pointerDown(screen.getByTestId(`canvas-node-${id}`), { button: 0, clientX: 300, clientY: 450, pointerId: 9, shiftKey });
      fireEvent.pointerUp(host, { clientX: 300, clientY: 450, pointerId: 9, shiftKey });
    };
    drop(host, transfer([{ file: png("late.png") }]), 900, 100);
    const touch = (type: "pointerDown" | "pointerMove" | "pointerUp", id: number, x: number) =>
      fireEvent[type](host, { pointerId: id, pointerType: "touch", button: 0, clientX: x, clientY: 600 });
    let finish: () => void;
    if (kind === "pinch") {
      touch("pointerDown", 1, 100);
      touch("pointerDown", 2, 300);
      touch("pointerMove", 2, 500);
      finish = () => {
        touch("pointerUp", 2, 500);
        touch("pointerUp", 1, 100);
      };
    } else {
      click(a);
      if (kind === "group") click(b, true);
      const handle = screen.getByRole("button", { name: kind === "group" ? "Resize 2 selected" : "Resize a" });
      fireEvent.pointerDown(handle, { button: 0, clientX: 400, clientY: 500, pointerId: 1 });
      fireEvent.pointerMove(host, { clientX: 440, clientY: 540, pointerId: 1, altKey: true });
      finish = () => fireEvent.pointerUp(host, { clientX: 440, clientY: 540, pointerId: 1, altKey: true });
    }
    await act(async () => open());
    await flush();
    await flush();
    expect(calls).toContain("item late");
    expect(nodes(doc)).toHaveLength(2);
    act(() => finish());
    await flush();
    await flush();
    const placed = nodes(doc).filter((n) => n.itemId === "u-late");
    expect(placed).toHaveLength(1);
    // Drop point (900, 100) at viewport (500, 400, zoom 1): world (400, -300), whatever the gesture did to the view.
    expect([placed[0]!.left, placed[0]!.top]).toEqual([400, -300]);
  });

  it("a placement that arrives during a pan is written at once at the drop-time point, and the pan carries on", async () => {
    let open!: () => void;
    gate = new Promise((r) => (open = r));
    const { doc, host } = renderHost();
    drop(host, transfer([{ file: png("panned.png") }]), 900, 100);
    fireEvent.pointerDown(host, { button: 1, clientX: 100, clientY: 600, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 200, clientY: 650, pointerId: 1 });
    await act(async () => open());
    await waitFor(() => expect(nodes(doc)).toHaveLength(1));
    expect([nodes(doc)[0]!.left, nodes(doc)[0]!.top]).toEqual([400, -300]);
    fireEvent.pointerMove(host, { clientX: 300, clientY: 700, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 300, clientY: 700, pointerId: 1 });
    expect(screen.getByTestId("canvas-world").style.transform).toBe("translate(700px, 500px) scale(1)");
  });

  it("one undo step removes one drop's placements, and only those", async () => {
    const doc = createCanvasDoc();
    const { host } = renderHost(doc);
    ops.placeItem(doc, { itemId: "fx-before", itemKind: "image", x: -900, y: 0, cache: { title: "before" } }, LOCAL);
    drop(host, transfer([{ file: png("one.png") }, { file: png("two.png") }]));
    await waitFor(() => expect(nodes(doc)).toHaveLength(3));
    undoKey(host);
    await waitFor(() => expect(nodes(doc).map((n) => n.itemId)).toEqual(["fx-before"]));
  });

  it("the result is dropped silently after a doc swap (refusal recovery) and after unmount; the item was still created", async () => {
    let open!: () => void;
    gate = new Promise((r) => (open = r));
    const old = createCanvasDoc();
    const { host, swap } = renderHost(old);
    drop(host, transfer([{ file: png("swapped.png") }]));
    const fresh = createCanvasDoc();
    swap(fresh);
    await act(async () => open());
    await waitFor(() => expect(calls).toContain("item swapped"));
    await flush();
    expect(nodes(old)).toHaveLength(0);
    expect(nodes(fresh)).toHaveLength(0);
    expect(screen.queryByTestId("canvas-error")).toBeNull();
    expect(screen.queryByTestId("canvas-file-uploading")).toBeNull();

    gate = new Promise((r) => (open = r));
    const doc = createCanvasDoc();
    cleanup();
    const second = renderHost(doc);
    drop(second.host, transfer([{ file: png("gone.png") }]));
    second.unmount();
    await act(async () => open());
    await waitFor(() => expect(calls).toContain("item gone"));
    expect(nodes(doc)).toHaveLength(0);
  });

  it("the tray's own drop is unchanged: a library item lands as a card with no upload", async () => {
    // The drop reads the item first (canvas audit B02): it is still in the library.
    made.set(FIXTURES.image.id, FIXTURES.image);
    const { doc, host } = renderHost();
    const s: ItemSummary = summaryFromItem(FIXTURES.image);
    const dt = transfer([], { types: [STASH_ITEM_MIME], data: { [STASH_ITEM_MIME]: JSON.stringify(s) } });
    expect(drop(host, dt, 600, 400, "dragover")).toBe(true);
    expect(drop(host, dt, 600, 400)).toBe(true);
    await waitFor(() => expect(nodes(doc).map((n) => [n.itemId, n.left, n.top])).toEqual([[FIXTURES.image.id, 100, 0]]));
    expect(calls).toEqual([]);
  });
});

describe("page-wide guard for file drags (N1a)", () => {
  it("prevents the browser default for files anywhere on the canvas page: canvas, tray, inspector, body", () => {
    const { doc, host } = renderHost(createCanvasDoc(), { trayOpen: true });
    const tray = screen.getByTestId("canvas-tray");
    const panel = document.createElement("div");
    panel.setAttribute("data-hotkey-boundary", "");
    host.appendChild(panel);
    const outside = document.createElement("div");
    document.body.appendChild(outside);
    for (const target of [host, tray, panel, outside, document.body]) {
      for (const type of ["dragover", "drop"]) expect(drop(target, transfer([{ file: new File(["%PDF"], "x.pdf", { type: "application/pdf" }) }]), 500, 400, type), `${type} on ${target.tagName}`).toBe(true);
    }
    // A file dropped on the tray or a panel is not uploaded; the notice says where to drop.
    drop(tray, transfer([{ file: png("on-tray.png") }]), 50, 50);
    expect(calls).toEqual([]);
    expect(nodes(doc)).toHaveLength(0);
    expect(screen.getByTestId("canvas-error").textContent).toContain("drop files on the canvas");
    outside.remove();
  });

  it("leaves text drags and file inputs alone", () => {
    renderHost();
    const field = document.createElement("textarea");
    document.body.appendChild(field);
    expect(drop(field, transfer([], { types: ["text/plain"], data: { "text/plain": "hello" } }), 0, 0, "dragover")).toBe(false);
    expect(drop(field, transfer([], { types: ["text/plain"], data: { "text/plain": "hello" } }), 0, 0, "drop")).toBe(false);
    const input = document.createElement("input");
    input.type = "file";
    document.body.appendChild(input);
    expect(drop(input, transfer([{ file: png("pick.png") }]), 0, 0, "drop")).toBe(false);
    field.remove();
    input.remove();
  });

  it("is removed with the canvas", () => {
    const off = installFileDropGuard(window);
    off();
    const outside = document.createElement("div");
    document.body.appendChild(outside);
    expect(drop(outside, transfer([{ file: png("x.png") }]), 0, 0, "dragover")).toBe(false);
    outside.remove();
  });
});

describe("file-drop helpers", () => {
  it("rows never overlap whatever the widths (centres: the first on the point, then edge + gap)", () => {
    const c = planRow({ x: 10, y: 5 }, [{ width: 100 }, { width: 300 }, { width: 50 }], 1e7, 20);
    // Edges: -40..60, 80..380, 400..450.
    expect(c).toEqual([{ x: 10, y: 5 }, { x: 230, y: 5 }, { x: 425, y: 5 }]);
  });
  it("splitDroppedFiles keeps drop order", () => {
    const r = splitDroppedFiles([{ file: png("b.png"), directory: false }, { file: new File(["x"], "a.txt", { type: "text/plain" }), directory: false }, { file: png("a.png"), directory: false }]);
    expect(r.ok.map((f) => f.name)).toEqual(["b.png", "a.png"]);
    expect(r.refused).toEqual(["a.txt"]);
  });
});
