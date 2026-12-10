/**
 * N1a fix batch 1 (review GPT-6.2 Sol, B1–B5, W1): desktop file drops on the real CanvasHost. Modelled on the review's
 * probes. The /new client path runs for real against a fetch that answers like the routes, including the re-read
 * GET /api/items/:id (404 once an item is gone); only readLocalMedia is stood in (jsdom cannot decode media).
 */
import { buildUserItem } from "@stash/data";
import { createCanvasDoc, createFrame, frameChildren, LOCAL, ops, updateProblem } from "@stash/doc";
import { CreateItemInputSchema, type StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalMedia } from "@/app/(library)/(browse)/new/_lib/draft";
import { CanvasHost } from "@/canvas/CanvasHost";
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

/** Route stand-in. `seen` keeps every request as "METHOD url" (scoped urls included). */
let seen: string[] = [];
let made = new Map<string, StashItem>();
let gates = new Map<string, Promise<void>>();
let seq = 0;
const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "video/mp4": "mp4" };
const routes = vi.fn(async (url: string, init?: RequestInit) => {
  const method = init?.method ?? "GET";
  seen.push(`${method} ${url}`);
  const path = url.replace(/^\/api\/w\/[^/]+/, "/api");
  if (method === "POST" && path === "/api/uploads") {
    const file = (init!.body as FormData).get("file") as File;
    const gate = gates.get(file.name);
    if (gate) await gate;
    const ext = EXT[file.type];
    if (!ext) return Response.json({ error: "only jpg, png, webp, gif, avif, mp4, webm and mov files" }, { status: 415 });
    return Response.json({ media: { root: "store", path: `uploads/u_${String(++seq).padStart(32, "0")}.${ext}` }, kind: ext === "mp4" ? "video" : "image", bytes: file.size, mime: file.type }, { status: 201 });
  }
  if (method === "POST" && path === "/api/items") {
    const input = CreateItemInputSchema.parse(JSON.parse(String(init!.body)));
    const item = buildUserItem(input, { id: `u-${input.title}` });
    made.set(item.id, item);
    return Response.json({ item, saves: [] }, { status: 201 });
  }
  const one = /^\/api\/items\/([^/?]+)$/.exec(path);
  if (method === "GET" && one) {
    const id = decodeURIComponent(one[1]!);
    const item = made.get(id) ?? (id === FIXTURES.image.id ? FIXTURES.image : undefined);
    return item ? Response.json({ item }) : Response.json({ error: "not found" }, { status: 404 });
  }
  if (method === "GET" && path.startsWith("/api/items?")) return Response.json({ items: [...made.values()].map(summaryFromItem), pageInfo: { nextCursor: null, total: made.size } });
  return Response.json({ error: "not found" }, { status: 404 });
});

beforeEach(() => {
  seen = [];
  made = new Map();
  gates = new Map();
  routes.mockClear();
  vi.stubGlobal("fetch", routes);
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

function renderHost(doc: Y.Doc = createCanvasDoc(), extra: Partial<Parameters<typeof CanvasHost>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 500, y: 400, zoom: 1 }} {...extra} />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => RECT;
  const swap = (d: Y.Doc) =>
    utils.rerender(
      <QueryClientProvider client={client}>
        <CanvasHost canvasId="test" doc={d} viewportSize={SIZE} initialViewport={{ x: 500, y: 400, zoom: 1 }} {...extra} />
      </QueryClientProvider>,
    );
  return { ...utils, doc, host, swap };
}
const png = (name: string) => new File(["x"], name, { type: "image/png" });
function drop(target: Element, files: File[], x = 900, y = 100) {
  const dt = {
    types: ["Files"],
    files,
    items: files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file, webkitGetAsEntry: () => ({ isDirectory: false }) })),
    getData: () => "",
    dropEffect: "none",
  };
  const ev = new MouseEvent("drop", { bubbles: true, cancelable: true, clientX: x, clientY: y });
  Object.defineProperty(ev, "dataTransfer", { value: dt });
  act(() => void target.dispatchEvent(ev));
}
/** A gate on one file's upload; returns its opener. */
function hold(name: string) {
  let open!: () => void;
  gates.set(name, new Promise<void>((r) => (open = r)));
  return () => act(async () => open());
}
const nodes = (doc: Y.Doc) => ops.listItemNodes(doc);
const ids = (doc: Y.Doc) => nodes(doc).map((n) => n.itemId).sort();
const undoKey = (host: HTMLElement) => {
  host.focus();
  fireEvent.keyDown(host, { key: "z", metaKey: true });
};
const flush = async (n = 3) => {
  for (let i = 0; i < n; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
};
const status = () => screen.queryByTestId("canvas-file-uploading")?.textContent ?? null;
const notice = () => screen.queryByTestId("canvas-error")?.textContent ?? "";

describe("B1: an item gone from the library before placement is never placed", () => {
  it("deleted while a later file still imports: named as failed, the rest placed in one step, the re-read used", async () => {
    const original = routes.getMockImplementation()!;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        // Another tab deletes the first item while the second file is created.
        if (init?.method === "POST" && url === "/api/items" && JSON.parse(String(init.body)).title === "second") made.delete("u-first");
        return original(url, init);
      }),
    );
    const { doc, host } = renderHost();
    drop(host, [png("first.png"), png("second.png")]);
    await waitFor(() => expect(nodes(doc)).toHaveLength(1));
    expect(ids(doc)).toEqual(["u-second"]);
    expect(notice()).toContain("first.png");
    expect(seen).toContain("GET /api/items/u-second");
    undoKey(host);
    await waitFor(() => expect(nodes(doc)).toHaveLength(0));
  });

  it("deleted while the drop is held by a move: read again at release, named, not placed", async () => {
    const doc = createCanvasDoc();
    const card = ops.placeItem(doc, { itemId: "fx-card", itemKind: "image", x: 0, y: 0, cache: { title: "card", width: 200, height: 200 } }, LOCAL);
    const { host } = renderHost(doc);
    const open = hold("held.png");
    drop(host, [png("held.png")]);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${card}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 560, clientY: 430, pointerId: 1, altKey: true });
    await open();
    await flush();
    expect(made.has("u-held")).toBe(true);
    expect(ids(doc)).toEqual(["fx-card"]);
    made.delete("u-held");
    fireEvent.pointerUp(host, { clientX: 560, clientY: 430, pointerId: 1, altKey: true });
    await flush();
    expect(ids(doc)).toEqual(["fx-card"]);
    expect(notice()).toContain("held.png");
  });
});

describe("B2: a batch keeps the workspace it was dropped in", () => {
  it("every upload, create and re-read stays in the drop's workspace after navigating away; nothing is placed", async () => {
    const prev = location.pathname;
    history.replaceState(null, "", "/w/alpha/canvas/old");
    try {
      const { host, unmount, doc } = renderHost();
      const open = hold("one.png");
      drop(host, [png("one.png"), png("two.png")]);
      await waitFor(() => expect(seen).toHaveLength(1));
      history.replaceState(null, "", "/w/beta/canvas/new");
      unmount();
      await open();
      await flush();
      expect(seen.length).toBeGreaterThan(1);
      expect(seen.filter((r) => !r.includes("/api/w/alpha/"))).toEqual([]);
      expect(nodes(doc)).toHaveLength(0);
    } finally {
      history.replaceState(null, "", prev);
    }
  });

  it("navigating to another workspace without unmounting: requests stay in the old one and nothing is placed", async () => {
    const prev = location.pathname;
    history.replaceState(null, "", "/w/alpha/canvas/old");
    try {
      const { host, doc } = renderHost();
      const open = hold("one.png");
      drop(host, [png("one.png")]);
      await waitFor(() => expect(seen).toHaveLength(1));
      history.replaceState(null, "", "/w/beta/canvas/old");
      await open();
      await flush();
      expect(seen.filter((r) => !r.includes("/api/w/alpha/"))).toEqual([]);
      expect(nodes(doc)).toHaveLength(0);
    } finally {
      history.replaceState(null, "", prev);
    }
  });
});

describe("B3: a pending membership Undo owns the placement", () => {
  it("a drop finishing while Undo reads its items waits; Undo reverses the membership, then the drop lands", async () => {
    let openRead!: () => void;
    const holdRead = new Promise<void>((r) => (openRead = r));
    let holding = false;
    let reads = 0;
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 320, y: 0 }, LOCAL);
    const card = ops.placeItem(doc, { itemId: FIXTURES.image.id, itemKind: "image", x: -750, y: 0, cache: { title: "move me", width: 200, height: 200 } }, LOCAL);
    const original = routes.getMockImplementation()!;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === `/api/items/${FIXTURES.image.id}`) {
          reads++;
          if (holding) await holdRead;
        }
        return original(url, init);
      }),
    );
    const { host } = renderHost(doc, { initialViewport: { x: 500, y: 400, zoom: 0.5 } });
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${card}`), { button: 0, clientX: 125, clientY: 400, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 660, clientY: 400, pointerId: 1, altKey: true });
    fireEvent.pointerUp(host, { clientX: 660, clientY: 400, pointerId: 1, altKey: true });
    await waitFor(() => expect(frameChildren(doc, frame)).toHaveLength(1));
    await flush();
    const before = reads;
    holding = true;
    const open = hold("late-undo.png");
    drop(host, [png("late-undo.png")]);
    undoKey(host);
    await waitFor(() => expect(reads).toBeGreaterThan(before));
    await open();
    await flush();
    expect(nodes(doc)).toHaveLength(0);
    expect(status()).toMatch(/waiting to place/i);
    await act(async () => openRead());
    await flush();
    expect(frameChildren(doc, frame)).toHaveLength(0);
    expect(ids(doc)).toEqual([FIXTURES.image.id, "u-late-undo"].sort());
    expect(status()).toBeNull();
  });

  it("a drop held by a gesture and then by a pending Undo writes once", async () => {
    let openRead!: () => void;
    const holdRead = new Promise<void>((r) => (openRead = r));
    let holding = false;
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 320, y: 0 }, LOCAL);
    const card = ops.placeItem(doc, { itemId: FIXTURES.image.id, itemKind: "image", x: -750, y: 0, cache: { title: "move me", width: 200, height: 200 } }, LOCAL);
    const other = ops.placeItem(doc, { itemId: "fx-other", itemKind: "image", x: -750, y: 500, cache: { title: "other", width: 200, height: 200 } }, LOCAL);
    const original = routes.getMockImplementation()!;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === `/api/items/${FIXTURES.image.id}` && holding) await holdRead;
        return original(url, init);
      }),
    );
    const { host } = renderHost(doc, { initialViewport: { x: 500, y: 400, zoom: 0.5 } });
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${card}`), { button: 0, clientX: 125, clientY: 400, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 660, clientY: 400, pointerId: 1, altKey: true });
    fireEvent.pointerUp(host, { clientX: 660, clientY: 400, pointerId: 1, altKey: true });
    await waitFor(() => expect(frameChildren(doc, frame)).toHaveLength(1));
    await flush();
    const open = hold("twice.png");
    drop(host, [png("twice.png")]);
    // A move of another card holds the drop ...
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${other}`), { button: 0, clientX: 125, clientY: 650, pointerId: 2 });
    fireEvent.pointerMove(host, { clientX: 135, clientY: 650, pointerId: 2, altKey: true });
    await open();
    await flush();
    expect(made.has("u-twice")).toBe(true);
    fireEvent.keyDown(host, { key: "Escape" });
    // ... and a membership Undo started in the same turn holds it again.
    holding = true;
    undoKey(host);
    await flush();
    expect(ids(doc).filter((i) => i === "u-twice")).toEqual([]);
    await act(async () => openRead());
    await flush();
    expect(ids(doc).filter((i) => i === "u-twice")).toEqual(["u-twice"]);
    expect(frameChildren(doc, frame)).toHaveLength(0);
  });
});

/** How many GETs `count()` gave when the doc first held `itemId` (later GETs are the placed card's own query). */
function readsAtWrite(doc: Y.Doc, itemId: string, count: () => number) {
  const at = { reads: -1 };
  doc.on("update", () => {
    if (at.reads < 0 && ids(doc).includes(itemId)) at.reads = count();
  });
  return at;
}
/** A GET of one created item that waits until the returned opener runs; `signals` keeps each request's signal. */
function stallRead(id: string) {
  const original = routes.getMockImplementation()!;
  let open!: () => void;
  const stall = new Promise<void>((r) => (open = r));
  const state = { reads: 0, signals: [] as (AbortSignal | undefined)[] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === `/api/items/${id}` && !init?.method) {
        state.reads++;
        state.signals.push(init?.signal ?? undefined);
        await stall;
      }
      return original(url, init);
    }),
  );
  return { state, open: () => act(async () => open()) };
}
const touch = (type: "pointerDown" | "pointerMove" | "pointerUp", target: HTMLElement, id: number, x: number, y: number) =>
  fireEvent[type](target, { pointerId: id, pointerType: "touch", button: 0, clientX: x, clientY: y, altKey: true });

describe("fix 2, read-back: a change of owner during a read means another read", () => {
  it("a move that starts and ends while the drop reads its items: read again, the deleted item named, the update valid", async () => {
    const doc = createCanvasDoc();
    const card = ops.placeItem(doc, { itemId: FIXTURES.image.id, itemKind: "image", x: 0, y: 0, cache: { title: "card", width: 200, height: 200 } }, LOCAL);
    const read = stallRead("u-two");
    const write = readsAtWrite(doc, "u-two", () => read.state.reads);
    const { host } = renderHost(doc);
    drop(host, [png("one.png"), png("two.png")]);
    await waitFor(() => expect(read.state.reads).toBe(1));
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${card}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 560, clientY: 430, pointerId: 1, altKey: true });
    made.delete("u-one");
    fireEvent.pointerUp(host, { clientX: 560, clientY: 430, pointerId: 1, altKey: true });
    await flush();
    const before = createCanvasDoc();
    Y.applyUpdate(before, Y.encodeStateAsUpdate(doc));
    await read.open();
    await flush();
    expect(write.reads).toBe(2);
    const problem = updateProblem(before, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(before)), { resolveItem: (id) => made.get(id) ?? (id === FIXTURES.image.id ? FIXTURES.image : null) });
    expect(problem).toBeNull();
    expect(ids(doc)).toEqual([FIXTURES.image.id, "u-two"]);
    expect(notice()).toContain("one.png (removed from the library before it was placed)");
    expect(status()).toBeNull();
  });

  it("re-reads stop after three: the fourth read is written", async () => {
    const doc = createCanvasDoc();
    const card = ops.placeItem(doc, { itemId: FIXTURES.image.id, itemKind: "image", x: 0, y: 0, cache: { title: "card", width: 200, height: 200 } }, LOCAL);
    const original = routes.getMockImplementation()!;
    const opens: (() => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/items/u-busy" && !init?.method) await new Promise<void>((r) => opens.push(r));
        return original(url, init);
      }),
    );
    const write = readsAtWrite(doc, "u-busy", () => opens.length);
    const { host } = renderHost(doc);
    drop(host, [png("busy.png")]);
    for (let n = 1; n <= 4; n++) {
      await waitFor(() => expect(opens).toHaveLength(n));
      // A whole move during every read.
      fireEvent.pointerDown(screen.getByTestId(`canvas-node-${card}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
      fireEvent.pointerMove(host, { clientX: 510, clientY: 400, pointerId: 1, altKey: true });
      fireEvent.pointerUp(host, { clientX: 510, clientY: 400, pointerId: 1, altKey: true });
      await act(async () => opens[n - 1]!());
      await flush();
    }
    expect(write.reads).toBe(4);
    expect(ids(doc)).toEqual([FIXTURES.image.id, "u-busy"]);
    expect(status()).toBeNull();
  });
});

describe("fix 2, read-back: a stalled read holds back only its own drop", () => {
  it("an independent later drop lands while an earlier read still waits; the waiting one lands after", async () => {
    const read = stallRead("u-stall");
    const { doc, host } = renderHost();
    drop(host, [png("stall.png")], 900, 100);
    await waitFor(() => expect(read.state.reads).toBe(1));
    expect(read.state.signals[0]).toBeInstanceOf(AbortSignal);
    drop(host, [png("independent.png")], 900, 200);
    await waitFor(() => expect(ids(doc)).toEqual(["u-independent"]));
    expect(status()).toMatch(/waiting to place 1 file/i);
    await read.open();
    await flush();
    expect(ids(doc)).toEqual(["u-independent", "u-stall"]);
    expect(status()).toBeNull();
  });

  it("a doc swap stops the old doc's read; the new doc's drop lands while it would still wait", async () => {
    const read = stallRead("u-old");
    const { doc, host, swap } = renderHost();
    drop(host, [png("old.png")]);
    await waitFor(() => expect(read.state.reads).toBe(1));
    const next = createCanvasDoc();
    swap(next);
    expect(read.state.signals[0]?.aborted).toBe(true);
    expect(status()).toBeNull();
    drop(host, [png("new.png")]);
    await waitFor(() => expect(ids(next)).toEqual(["u-new"]));
    await read.open();
    await flush();
    expect(ids(doc)).toEqual([]);
    expect(ids(next)).toEqual(["u-new"]);
    expect(status()).toBeNull();
  });
});

describe("fix 2, B2: a drop finishing after the address moved refreshes nothing", () => {
  it("unscoped drop, address now in a workspace, tray open: no read of the new workspace, nothing placed", async () => {
    const prev = location.pathname;
    history.replaceState(null, "", "/canvas/old");
    try {
      const { doc, host } = renderHost(createCanvasDoc(), { trayOpen: true });
      await waitFor(() => expect(screen.getByTestId("canvas-tray").textContent).toContain("No items"));
      await flush();
      seen = [];
      const open = hold("one.png");
      drop(host, [png("one.png"), png("two.png")]);
      await waitFor(() => expect(seen).toContain("POST /api/uploads"));
      history.replaceState(null, "", "/w/beta/canvas/new");
      await open();
      await flush();
      expect(seen).toEqual(["POST /api/uploads", "POST /api/items", "POST /api/uploads", "POST /api/items"]);
      expect(ids(doc)).toEqual([]);
      expect(status()).toBeNull();
    } finally {
      history.replaceState(null, "", prev);
    }
  });
});

describe("fix 2, B4: window blur does not end a gesture; held drops wait for its real end", () => {
  it("(a) blur, refocus, the same mouse goes on: the move commits (+80); the drop lands after release", async () => {
    const doc = createCanvasDoc();
    const card = ops.placeItem(doc, { itemId: FIXTURES.image.id, itemKind: "image", x: 0, y: 0, width: 200, height: 200, cache: { title: "card" } }, LOCAL);
    const { host } = renderHost(doc);
    drop(host, [png("pending.png")]);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${card}`), { pointerId: 1, button: 0, buttons: 1, clientX: 500, clientY: 400 });
    fireEvent.pointerMove(host, { pointerId: 1, buttons: 1, clientX: 540, clientY: 400, altKey: true });
    await waitFor(() => expect(status()).toMatch(/waiting to place 1 file/i));
    fireEvent.blur(window);
    fireEvent.focus(window);
    fireEvent.pointerMove(host, { pointerId: 1, buttons: 1, clientX: 580, clientY: 400, altKey: true });
    expect(ids(doc)).toEqual([FIXTURES.image.id]);
    fireEvent.pointerUp(host, { pointerId: 1, buttons: 0, clientX: 580, clientY: 400, altKey: true });
    await flush();
    expect(nodes(doc).find((n) => n.id === card)!.left).toBe(80);
    expect(ids(doc)).toEqual([FIXTURES.image.id, "u-pending"]);
    expect(status()).toBeNull();
  });

  it("(b) touch move, blur: the drop still waits; the next one-finger gesture does what it did on 13f0ccc5", async () => {
    const doc = createCanvasDoc();
    const card = ops.placeItem(doc, { itemId: FIXTURES.image.id, itemKind: "image", x: 0, y: 0, width: 200, height: 200, cache: { title: "card" } }, LOCAL);
    const { host } = renderHost(doc);
    drop(host, [png("held.png")]);
    touch("pointerDown", screen.getByTestId(`canvas-node-${card}`), 1, 500, 400);
    touch("pointerMove", host, 1, 560, 430);
    await waitFor(() => expect(status()).toMatch(/waiting to place 1 file/i));
    fireEvent.blur(window);
    await flush();
    expect(nodes(doc).find((n) => n.id === card)!.left).toBe(60);
    expect(status()).toMatch(/waiting to place 1 file/i);
    expect(ids(doc)).toEqual([FIXTURES.image.id]);
    // As on 13f0ccc5 (measured there): finger 1 was never lifted, so finger 2 makes a pinch, which takes the move back.
    touch("pointerDown", screen.getByTestId(`canvas-node-${card}`), 2, 500, 400);
    touch("pointerMove", host, 2, 540, 400);
    touch("pointerUp", host, 2, 540, 400);
    await flush();
    expect(nodes(doc).find((n) => n.id === card)!.left).toBe(0);
    expect(host.innerHTML).toContain("translate(533.875px, 406.938px) scale(0.537484)");
    // The pinch ended with that lift: the drop lands now.
    expect(ids(doc)).toEqual([FIXTURES.image.id, "u-held"]);
    expect(status()).toBeNull();
  });

  it("(c) the waiting status shows the whole time a drop is held, blur included", async () => {
    const doc = createCanvasDoc();
    const card = ops.placeItem(doc, { itemId: FIXTURES.image.id, itemKind: "image", x: 0, y: 0, width: 200, height: 200, cache: { title: "card" } }, LOCAL);
    const { host } = renderHost(doc);
    const open = hold("held.png");
    drop(host, [png("held.png")]);
    expect(status()).toMatch(/uploading 1 file/i);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${card}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 520, clientY: 400, pointerId: 1, altKey: true });
    await open();
    await flush();
    const seenStatus: (string | null)[] = [status()];
    fireEvent.blur(window);
    await flush();
    seenStatus.push(status());
    fireEvent.pointerMove(host, { clientX: 540, clientY: 400, pointerId: 1, altKey: true });
    await flush();
    seenStatus.push(status());
    expect(seenStatus.every((s) => /waiting to place 1 file/i.test(s ?? ""))).toBe(true);
    expect(ids(doc)).toEqual([FIXTURES.image.id]);
    fireEvent.pointerUp(host, { clientX: 540, clientY: 400, pointerId: 1, altKey: true });
    await flush();
    expect(ids(doc)).toEqual([FIXTURES.image.id, "u-held"]);
    expect(status()).toBeNull();
  });

  it("(d) mouse move, blur, no release: the drop waits, and the next press and release lands it", async () => {
    const doc = createCanvasDoc();
    const card = ops.placeItem(doc, { itemId: FIXTURES.image.id, itemKind: "image", x: 0, y: 0, width: 200, height: 200, cache: { title: "card" } }, LOCAL);
    const { host } = renderHost(doc);
    drop(host, [png("stuck.png")]);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${card}`), { pointerId: 1, button: 0, buttons: 1, clientX: 500, clientY: 400 });
    fireEvent.pointerMove(host, { pointerId: 1, buttons: 1, clientX: 540, clientY: 400, altKey: true });
    await waitFor(() => expect(status()).toMatch(/waiting to place 1 file/i));
    fireEvent.blur(window);
    await flush();
    expect(ids(doc)).toEqual([FIXTURES.image.id]);
    // The mouse was released outside the window: the next press is a new one, on the empty canvas.
    fireEvent.pointerDown(host, { pointerId: 1, button: 0, buttons: 1, clientX: 900, clientY: 700 });
    fireEvent.pointerUp(host, { pointerId: 1, buttons: 0, clientX: 900, clientY: 700 });
    await flush();
    expect(ids(doc)).toEqual([FIXTURES.image.id, "u-stuck"]);
    expect(status()).toBeNull();
  });

  it("a released move still settling its frame membership is left alone by blur (N4)", async () => {
    let openRead!: () => void;
    const holdRead = new Promise<void>((r) => (openRead = r));
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 320, y: 0 }, LOCAL);
    const card = ops.placeItem(doc, { itemId: FIXTURES.image.id, itemKind: "image", x: -750, y: 0, cache: { title: "move me", width: 200, height: 200 } }, LOCAL);
    const original = routes.getMockImplementation()!;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === `/api/items/${FIXTURES.image.id}`) await holdRead;
        return original(url, init);
      }),
    );
    const { host } = renderHost(doc, { initialViewport: { x: 500, y: 400, zoom: 0.5 } });
    const open = hold("settling.png");
    drop(host, [png("settling.png")]);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${card}`), { button: 0, clientX: 125, clientY: 400, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 660, clientY: 400, pointerId: 1, altKey: true });
    fireEvent.pointerUp(host, { clientX: 660, clientY: 400, pointerId: 1, altKey: true });
    await open();
    await flush();
    fireEvent.blur(window);
    await flush();
    expect(ids(doc)).toEqual([FIXTURES.image.id]);
    await act(async () => openRead());
    await flush();
    expect(frameChildren(doc, frame)).toHaveLength(1);
    expect(ids(doc)).toEqual(["u-settling"]);
  });
});

describe("B5: a supported file the browser gave no type", () => {
  it.each(["", "application/octet-stream"])("type %j with a .png name is uploaded and placed; an unknown extension is still named", async (type) => {
    const { doc, host } = renderHost();
    drop(host, [new File(["x"], "no-type.png", { type }), new File(["x"], "notes.txt", { type })]);
    await waitFor(() => expect(nodes(doc)).toHaveLength(1));
    expect(ids(doc)).toEqual(["u-no-type"]);
    expect(seen.filter((r) => r.startsWith("POST"))).toEqual(["POST /api/uploads", "POST /api/items"]);
    expect(notice()).toContain("notes.txt");
    expect(notice()).not.toContain("no-type.png");
  });
});

describe("W1: the open tray shows a dropped file's item", () => {
  it("the tray list is read again after the batch's creates", async () => {
    const { doc, host } = renderHost(createCanvasDoc(), { trayOpen: true });
    const tray = screen.getByTestId("canvas-tray");
    await waitFor(() => expect(tray.textContent).toContain("No items"));
    drop(host, [png("visible-in-tray.png")]);
    await waitFor(() => expect(nodes(doc)).toHaveLength(1));
    // The tile names its item in its label.
    await waitFor(() => expect(within(tray).getByTestId("canvas-tray-item-u-visible-in-tray").getAttribute("aria-label")).toContain("visible-in-tray"));
  });
});
