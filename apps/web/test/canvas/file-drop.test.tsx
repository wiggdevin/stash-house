import { buildUserItem } from "@stash/data";
import { createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, ops, remove, setLocked, updateProblem } from "@stash/doc";
import { CreateItemInputSchema, type StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { LocalMedia } from "@/app/(library)/(browse)/new/_lib/draft";
import { STASH_ITEM_MIME } from "@/canvas/CanvasTray";
import { DROP_GAP, installFileDropGuard, planRow, splitDroppedFiles } from "@/canvas/file-drop";
import { summaryFromItem } from "@/canvas/summary";
import { dragNode, flush as flushOnce, pickNode, renderHost, touchPtr, undoKey, worldTransform } from "./helpers";

vi.mock("@/app/(library)/(browse)/new/_lib/client", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/app/(library)/(browse)/new/_lib/client")>();
  const readLocalMedia = async (file: File): Promise<LocalMedia> => {
    if (file.type.startsWith("video/")) return { file, previewUrl: "blob:v", kind: "video", width: 640, height: 360, durationS: 3, poster: { file: new File(["p"], "poster.jpg", { type: "image/jpeg" }), previewUrl: "blob:p" } };
    if (file.type.startsWith("image/")) return { file, previewUrl: "blob:i", kind: "image", width: 800, height: 600, durationS: null, poster: null };
    throw new Error("Use a jpg, png, webp, gif, avif, mp4, webm or mov file.");
  };
  return { ...real, readLocalMedia };
});

let seen: string[] = [], calls: string[] = [], failName: string | null = null, seq = 0;
let made = new Map<string, StashItem>(), gates = new Map<string, Promise<void>>();
const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "video/mp4": "mp4" };

const routes = vi.fn(async (url: string, init?: RequestInit) => {
  const method = init?.method ?? "GET", path = url.replace(/^\/api\/w\/[^/]+/, "/api");
  seen.push(`${method} ${url}`);
  if (method === "POST" && path === "/api/uploads") {
    const file = (init!.body as FormData).get("file") as File;
    calls.push(`upload ${file.name}`);
    const g = gates.get(file.name) ?? gates.get("*");
    if (g) await g;
    const ext = EXT[file.type];
    if (file.name === failName || !ext) return Response.json({ error: "only jpg, png, webp, gif, avif, mp4, webm and mov files" }, { status: 415 });
    return Response.json({ media: { root: "store", path: `uploads/u_${String(++seq).padStart(32, "0")}.${ext}` }, kind: ext === "mp4" ? "video" : "image", bytes: file.size, mime: file.type }, { status: 201 });
  }
  if (method === "POST" && path === "/api/items") {
    const input = CreateItemInputSchema.parse(JSON.parse(String(init!.body)));
    calls.push(`item ${input.title}`);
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

beforeEach(() => { seen = []; calls = []; failName = null; made = new Map(); gates = new Map(); routes.mockClear(); vi.stubGlobal("fetch", routes); URL.revokeObjectURL = vi.fn(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete window.stash; });

const png = (name: string, size = 10) => new File(["x".repeat(size)], name, { type: "image/png" });
const nodes = (doc: Y.Doc) => ops.listItemNodes(doc);
const ids = (doc: Y.Doc) => nodes(doc).map((n) => n.itemId).sort();
const status = () => screen.queryByTestId("canvas-file-uploading")?.textContent ?? null;
const notice = () => screen.queryByTestId("canvas-error")?.textContent ?? "";
const flush = async (n = 3) => { for (let i = 0; i < n; i++) await flushOnce(); };
const hold = (name = "*") => { let open!: () => void; gates.set(name, new Promise<void>((r) => (open = r))); return () => act(async () => open()); };
const placeImg = (doc: Y.Doc, x = 0, title = "card") => ops.placeItem(doc, { itemId: FIXTURES.image.id, itemKind: "image", x, y: 0, width: 200, height: 200, cache: { title, width: 200, height: 200 } }, LOCAL);

const transfer = (entries: { file: File; directory?: boolean }[], extra: { types?: string[]; data?: Record<string, string> } = {}) => ({
  types: extra.types ?? ["Files"], files: entries.map((e) => e.file), dropEffect: "none",
  items: entries.map((e) => ({ kind: "file", type: e.file.type, getAsFile: () => e.file, webkitGetAsEntry: () => ({ isDirectory: !!e.directory }) })),
  getData: (t: string) => extra.data?.[t] ?? "",
});
function dropDt(target: Element, dt: ReturnType<typeof transfer>, x = 500, y = 400, type = "drop") {
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
  Object.defineProperty(ev, "dataTransfer", { value: dt });
  act(() => void target.dispatchEvent(ev));
  return ev.defaultPrevented;
}
const dropFiles = (target: Element, files: File[], x = 900, y = 100) => dropDt(target, transfer(files.map((file) => ({ file }))), x, y);

function stallRead(id: string) {
  const orig = routes.getMockImplementation()!;
  let open!: () => void;
  const stall = new Promise<void>((r) => (open = r));
  const state = { reads: 0, signals: [] as (AbortSignal | undefined)[] };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `/api/items/${id}` && !init?.method) { state.reads++; state.signals.push(init?.signal ?? undefined); await stall; }
    return orig(url, init);
  }));
  return { state, open: () => act(async () => open()) };
}

describe("file drop core, frames, tray & page guard", () => {
  it("uploads single image, video+poster, multi-file row, unknown MIME and partial/full rejections", async () => {
    const { doc, host } = renderHost();
    expect(dropDt(host, transfer([{ file: png("Hero shot.png") }]), 700, 400)).toBe(true);
    expect(status()).toContain("1 file");
    await waitFor(() => expect(nodes(doc)).toHaveLength(1));
    expect(calls).toEqual(["upload Hero shot.png", "item Hero shot"]);
    expect([nodes(doc)[0]!.itemId, nodes(doc)[0]!.itemKind, nodes(doc)[0]!.left, nodes(doc)[0]!.top]).toEqual(["u-Hero shot", "image", 200, 0]);
    expect(JSON.stringify(doc.toJSON())).not.toMatch(/uploading/i);
    expect(status()).toBeNull();

    calls = [];
    dropFiles(host, [new File(["v"], "clip.mp4", { type: "video/mp4" })], 500, 400);
    await waitFor(() => expect(nodes(doc)).toHaveLength(2));
    expect(calls).toEqual(["upload clip.mp4", "upload poster.jpg", "item clip"]);
    expect(nodes(doc).find((n) => n.itemId === "u-clip")!.cache.cover).toMatch(/\/media\/store\/uploads\/u_\d+\.jpg$/);
    cleanup();

    calls = [];
    const multi = renderHost();
    dropFiles(multi.host, [png("a.png"), new File(["g"], "b.gif", { type: "image/gif" }), png("c.png")], 500, 400);
    await waitFor(() => expect(nodes(multi.doc)).toHaveLength(3));
    expect(calls).toEqual(["upload a.png", "item a", "upload b.gif", "item b", "upload c.png", "item c"]);
    const placed = nodes(multi.doc).sort((p, q) => p.left - q.left);
    expect(placed.map((n) => [n.itemId, n.itemKind])).toEqual([["u-a", "image"], ["u-b", "image"], ["u-c", "image"]]);
    expect(placed[1]!.left - placed[1]!.width / 2).toBeCloseTo(placed[0]!.left + placed[0]!.width / 2 + DROP_GAP);
    undoKey(multi.host);
    await waitFor(() => expect(nodes(multi.doc)).toHaveLength(0));
    cleanup();

    calls = [];
    const rej = renderHost(), big = png("huge.png");
    Object.defineProperty(big, "size", { value: 200 * 1024 * 1024 + 1 });
    dropDt(rej.host, transfer([
      { file: new File(["# hi"], "DESIGN.md", { type: "text/markdown" }) }, { file: new File(["f"], "Inter.woff2", { type: "font/woff2" }) },
      { file: new File(["%PDF"], "brief.pdf", { type: "application/pdf" }) }, { file: new File([""], "refs", { type: "" }), directory: true },
      { file: new File([""], "empty.png", { type: "image/png" }) }, { file: big },
    ]));
    expect(calls).toEqual([]);
    for (const name of ["DESIGN.md", "Inter.woff2", "brief.pdf", "refs", "empty.png", "huge.png"]) expect(notice()).toContain(name);
    failName = "bad.png";
    dropFiles(rej.host, [png("ok1.png"), png("bad.png"), new File(["n"], "notes.md", { type: "text/markdown" }), png("ok2.png")]);
    await waitFor(() => expect(ids(rej.doc)).toEqual(["u-ok1", "u-ok2"]));
    expect(notice()).toContain("notes.md"); expect(notice()).toMatch(/failed bad\.png/);
    cleanup();

    for (const type of ["", "application/octet-stream"]) {
      seen = [];
      const u = renderHost();
      dropFiles(u.host, [new File(["x"], "no-type.png", { type }), new File(["x"], "notes.txt", { type })]);
      await waitFor(() => expect(ids(u.doc)).toEqual(["u-no-type"]));
      expect(seen.filter((r) => r.startsWith("POST"))).toEqual(["POST /api/uploads", "POST /api/items"]);
      expect(notice()).toContain("notes.txt");
      cleanup();
    }
  });

  it("drops into unlocked frames, falls back to loose cards if locked/deleted, and preserves native tray drop & tray refresh", async () => {
    const doc = createCanvasDoc(), frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    const { host } = renderHost(doc, { initialViewport: { x: 600, y: 400, zoom: 0.5 } });
    dropFiles(host, [png("in.png")], 620, 420);
    await waitFor(() => expect(frameChildren(doc, frame)).toHaveLength(1));
    expect(nodes(doc)).toHaveLength(0);
    cleanup();

    for (const change of ["locked-before", "lock", "delete"] as const) {
      const d = createCanvasDoc(), f = createFrame(d, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
      if (change === "locked-before") setLocked(d, [f], true, LOCAL);
      const open = change === "locked-before" ? null : hold();
      const r = renderHost(d, { initialViewport: { x: 600, y: 400, zoom: 0.5 } });
      dropFiles(r.host, [png(`late-${change}.png`)], 620, 420);
      if (change === "lock") setLocked(d, [f], true, LOCAL);
      if (change === "delete") remove(d, [f], LOCAL);
      if (open) await open();
      await waitFor(() => expect(nodes(d)).toHaveLength(1));
      expect([nodes(d)[0]!.left, nodes(d)[0]!.top]).toEqual([40, 40]);
      expect(change === "delete" ? getFrame(d, f) : frameChildren(d, f)).toEqual(change === "delete" ? null : []);
      cleanup();
    }

    made.set(FIXTURES.image.id, FIXTURES.image);
    const trayRun = renderHost(createCanvasDoc(), { trayOpen: true });
    const dt = transfer([], { types: [STASH_ITEM_MIME], data: { [STASH_ITEM_MIME]: JSON.stringify(summaryFromItem(FIXTURES.image)) } });
    expect([dropDt(trayRun.host, dt, 600, 400, "dragover"), dropDt(trayRun.host, dt, 600, 400)]).toEqual([true, true]);
    await waitFor(() => expect(nodes(trayRun.doc).map((n) => [n.itemId, n.left, n.top])).toEqual([[FIXTURES.image.id, 100, 0]]));
    dropFiles(trayRun.host, [png("visible-in-tray.png")]);
    await waitFor(() => expect(within(screen.getByTestId("canvas-tray")).getByTestId("canvas-tray-item-u-visible-in-tray").getAttribute("aria-label")).toContain("visible-in-tray"));
  });

  it("page-wide file-drop guard blocks browser default everywhere except text drags and file inputs, and cleans up", () => {
    const { doc, host } = renderHost(createCanvasDoc(), { trayOpen: true }), tray = screen.getByTestId("canvas-tray");
    const panel = document.createElement("div"); panel.setAttribute("data-hotkey-boundary", ""); host.appendChild(panel);
    const outside = document.createElement("div"); document.body.appendChild(outside);
    for (const target of [host, tray, panel, outside, document.body]) {
      for (const type of ["dragover", "drop"]) expect(dropDt(target, transfer([{ file: new File(["%PDF"], "x.pdf", { type: "application/pdf" }) }]), 500, 400, type)).toBe(true);
    }
    dropFiles(tray, [png("on-tray.png")], 50, 50);
    expect([calls, nodes(doc).length]).toEqual([[], 0]);
    expect(notice()).toContain("drop files on the canvas");

    const field = document.createElement("textarea"), input = document.createElement("input");
    input.type = "file"; document.body.append(field, input);
    const txt = transfer([], { types: ["text/plain"], data: { "text/plain": "hello" } });
    expect([dropDt(field, txt, 0, 0, "dragover"), dropDt(field, txt, 0, 0, "drop"), dropDt(input, transfer([{ file: png("pick.png") }]), 0, 0, "drop")]).toEqual([false, false, false]);
    field.remove(); input.remove(); outside.remove(); cleanup();

    const off = installFileDropGuard(window); off();
    const after = document.createElement("div"); document.body.appendChild(after);
    expect(dropDt(after, transfer([{ file: png("x.png") }]), 0, 0, "dragover")).toBe(false);
    after.remove();
    expect(planRow({ x: 10, y: 5 }, [{ width: 100 }, { width: 300 }, { width: 50 }], 1e7, 20)).toEqual([{ x: 10, y: 5 }, { x: 230, y: 5 }, { x: 425, y: 5 }]);
    expect(splitDroppedFiles([{ file: png("b.png"), directory: false }, { file: new File(["x"], "a.txt", { type: "text/plain" }), directory: false }, { file: png("a.png"), directory: false }]).ok.map((f) => f.name)).toEqual(["b.png", "a.png"]);
  });
});

describe("file drop gesture holding, read-back, workspace scope & blur safety", () => {
  it.each(["move", "resize", "group", "pinch"] as const)("holds placement during %s and commits once when it ends", async (kind) => {
    const open = hold(), doc = createCanvasDoc();
    const a = ops.placeItem(doc, { itemId: "fx-a", itemKind: "image", x: -300, y: 0, width: 200, height: 200, cache: { title: "a" } }, LOCAL);
    const b = ops.placeItem(doc, { itemId: "fx-b", itemKind: "image", x: -50, y: 0, width: 200, height: 200, cache: { title: "b" } }, LOCAL);
    const { host } = renderHost(doc);
    dropFiles(host, [png("late.png")], 900, 100);
    let finish: () => void;
    if (kind === "move") {
      dragNode(`canvas-node-${a}`, [500, 400], [560, 430], { pointerId: 1, altKey: true, release: false });
      finish = () => fireEvent.pointerUp(host, { clientX: 560, clientY: 430, pointerId: 1, altKey: true });
    } else if (kind === "pinch") {
      touchPtr("pointerDown", host, 1, 100, 600, { altKey: true }); touchPtr("pointerDown", host, 2, 300, 600, { altKey: true }); touchPtr("pointerMove", host, 2, 500, 600, { altKey: true });
      finish = () => { touchPtr("pointerUp", host, 2, 500, 600, { altKey: true }); touchPtr("pointerUp", host, 1, 100, 600, { altKey: true }); };
    } else {
      pickNode(`canvas-node-${a}`, 9); if (kind === "group") pickNode(`canvas-node-${b}`, 9, { shiftKey: true });
      fireEvent.pointerDown(screen.getByRole("button", { name: kind === "group" ? "Resize 2 selected" : "Resize a" }), { button: 0, clientX: 400, clientY: 500, pointerId: 1 });
      fireEvent.pointerMove(host, { clientX: 440, clientY: 540, pointerId: 1, altKey: true });
      finish = () => fireEvent.pointerUp(host, { clientX: 440, clientY: 540, pointerId: 1, altKey: true });
    }
    await open(); await flush();
    expect(nodes(doc)).toHaveLength(2);
    act(() => finish()); await flush();
    const placed = nodes(doc).filter((n) => n.itemId === "u-late");
    expect(placed).toHaveLength(1);
    expect([placed[0]!.left, placed[0]!.top]).toEqual([400, -300]);
    if (kind === "move") {
      undoKey(host); await waitFor(() => expect(nodes(doc)).toHaveLength(2));
      expect(nodes(doc).find((n) => n.id === a)!.left).toBe(-240);
      undoKey(host); await waitFor(() => expect(nodes(doc).find((n) => n.id === a)!.left).toBe(-300));
    }
  });

  it("places immediately during pan, drops silently on doc swap/unmount, and isolates stalled reads", async () => {
    const open = hold(), { doc, host } = renderHost();
    dropFiles(host, [png("panned.png")], 900, 100);
    fireEvent.pointerDown(host, { button: 1, clientX: 100, clientY: 600, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 200, clientY: 650, pointerId: 1 });
    await open(); await waitFor(() => expect(nodes(doc)).toHaveLength(1));
    fireEvent.pointerMove(host, { clientX: 300, clientY: 700, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 300, clientY: 700, pointerId: 1 });
    expect(worldTransform()).toBe("translate(700px, 500px) scale(1)");
    cleanup();

    const read = stallRead("u-stall"), r2 = renderHost();
    dropFiles(r2.host, [png("stall.png")], 900, 100);
    await waitFor(() => expect(read.state.reads).toBe(1));
    dropFiles(r2.host, [png("independent.png")], 900, 200);
    await waitFor(() => expect(ids(r2.doc)).toEqual(["u-independent"]));
    expect(status()).toMatch(/waiting to place 1 file/i);
    await read.open(); await flush();
    expect(ids(r2.doc)).toEqual(["u-independent", "u-stall"]);
    cleanup();

    const readOld = stallRead("u-old"), r3 = renderHost(), fresh = createCanvasDoc();
    dropFiles(r3.host, [png("old.png")]);
    await waitFor(() => expect(readOld.state.reads).toBe(1));
    r3.swap(fresh);
    expect([readOld.state.signals[0]?.aborted, status()]).toEqual([true, null]);
    dropFiles(r3.host, [png("new.png")]);
    await waitFor(() => expect(ids(fresh)).toEqual(["u-new"]));
    await readOld.open(); await flush();
    expect([ids(r3.doc), ids(fresh)]).toEqual([[], ["u-new"]]);
  });

  it("re-reads deleted items during batch/move/undo and caps re-reads at 4", async () => {
    const orig = routes.getMockImplementation()!;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST" && url === "/api/items" && JSON.parse(String(init.body)).title === "second") made.delete("u-first");
      return orig(url, init);
    }));
    const r1 = renderHost();
    dropFiles(r1.host, [png("first.png"), png("second.png")]);
    await waitFor(() => expect(ids(r1.doc)).toEqual(["u-second"]));
    expect(notice()).toContain("first.png");
    cleanup();

    const d2 = createCanvasDoc(), card = placeImg(d2), read = stallRead("u-two");
    let readsAtWrite = -1;
    d2.on("update", () => { if (readsAtWrite < 0 && ids(d2).includes("u-two")) readsAtWrite = read.state.reads; });
    const r2 = renderHost(d2);
    dropFiles(r2.host, [png("one.png"), png("two.png")]);
    await waitFor(() => expect(read.state.reads).toBe(1));
    dragNode(`canvas-node-${card}`, [500, 400], [560, 430], { pointerId: 1, altKey: true, release: false });
    made.delete("u-one");
    fireEvent.pointerUp(r2.host, { clientX: 560, clientY: 430, pointerId: 1, altKey: true });
    await flush();
    const before = createCanvasDoc(); Y.applyUpdate(before, Y.encodeStateAsUpdate(d2));
    await read.open(); await flush();
    expect(readsAtWrite).toBe(2);
    expect(updateProblem(before, Y.encodeStateAsUpdate(d2, Y.encodeStateVector(before)), { resolveItem: (id) => made.get(id) ?? (id === FIXTURES.image.id ? FIXTURES.image : null) })).toBeNull();
    expect(ids(d2)).toEqual([FIXTURES.image.id, "u-two"]);
    expect(notice()).toContain("one.png (removed from the library before it was placed)");
    cleanup();

    const d3 = createCanvasDoc(), c3 = placeImg(d3), opens: (() => void)[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/items/u-busy" && !init?.method) await new Promise<void>((r) => opens.push(r));
      return orig(url, init);
    }));
    let capped = -1;
    d3.on("update", () => { if (capped < 0 && ids(d3).includes("u-busy")) capped = opens.length; });
    const r3 = renderHost(d3);
    dropFiles(r3.host, [png("busy.png")]);
    for (let n = 1; n <= 4; n++) {
      await waitFor(() => expect(opens).toHaveLength(n));
      dragNode(`canvas-node-${c3}`, [500, 400], [510, 400], { pointerId: 1, altKey: true });
      await act(async () => opens[n - 1]!()); await flush();
    }
    expect([capped, ids(d3)]).toEqual([4, [FIXTURES.image.id, "u-busy"]]);
  });

  it("holds drop across pending membership undo, preserves workspace scope, and ignores window blur mid-gesture", async () => {
    let openRead!: () => void, holding = false, reads = 0;
    const holdRead = new Promise<void>((r) => (openRead = r)), orig = routes.getMockImplementation()!;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === `/api/items/${FIXTURES.image.id}`) { reads++; if (holding) await holdRead; }
      return orig(url, init);
    }));
    const doc = createCanvasDoc(), frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 320, y: 0 }, LOCAL), card = placeImg(doc, -750, "move me");
    const { host } = renderHost(doc, { initialViewport: { x: 500, y: 400, zoom: 0.5 } });
    dragNode(`canvas-node-${card}`, [125, 400], [660, 400], { pointerId: 1, altKey: true });
    await waitFor(() => expect(frameChildren(doc, frame)).toHaveLength(1));
    await flush();
    const before = reads; holding = true;
    const open = hold("late-undo.png");
    dropFiles(host, [png("late-undo.png")]);
    undoKey(host);
    await waitFor(() => expect(reads).toBeGreaterThan(before));
    await open(); await flush();
    expect(nodes(doc)).toHaveLength(0); expect(status()).toMatch(/waiting to place/i);
    await act(async () => openRead()); await flush();
    expect([frameChildren(doc, frame).length, ids(doc)]).toEqual([0, [FIXTURES.image.id, "u-late-undo"].sort()]);
    cleanup();

    const prev = location.pathname;
    history.replaceState(null, "", "/w/alpha/canvas/old");
    try {
      seen = [];
      const r = renderHost(), o = hold("one.png");
      dropFiles(r.host, [png("one.png"), png("two.png")]);
      await waitFor(() => expect(seen).toHaveLength(1));
      history.replaceState(null, "", "/w/beta/canvas/new");
      await o(); await flush();
      expect([seen.filter((x) => !x.includes("/api/w/alpha/")), nodes(r.doc).length]).toEqual([[], 0]);
    } finally { history.replaceState(null, "", prev); }
    cleanup();

    // Window blur does not prematurely end mouse or touch gesture.
    const dm = createCanvasDoc(), cm = placeImg(dm), rm = renderHost(dm);
    dropFiles(rm.host, [png("pending.png")]);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${cm}`), { pointerId: 1, button: 0, buttons: 1, clientX: 500, clientY: 400 });
    fireEvent.pointerMove(rm.host, { pointerId: 1, buttons: 1, clientX: 540, clientY: 400, altKey: true });
    await waitFor(() => expect(status()).toMatch(/waiting to place 1 file/i));
    fireEvent.blur(window); fireEvent.focus(window);
    fireEvent.pointerMove(rm.host, { pointerId: 1, buttons: 1, clientX: 580, clientY: 400, altKey: true });
    expect(ids(dm)).toEqual([FIXTURES.image.id]);
    fireEvent.pointerUp(rm.host, { pointerId: 1, buttons: 0, clientX: 580, clientY: 400, altKey: true });
    await flush();
    expect([nodes(dm).find((n) => n.id === cm)!.left, ids(dm)]).toEqual([80, [FIXTURES.image.id, "u-pending"]]);
    cleanup();

    const dt = createCanvasDoc(), ct = placeImg(dt), rt = renderHost(dt);
    dropFiles(rt.host, [png("held.png")]);
    touchPtr("pointerDown", screen.getByTestId(`canvas-node-${ct}`), 1, 500, 400, { altKey: true });
    touchPtr("pointerMove", rt.host, 1, 560, 430, { altKey: true });
    await waitFor(() => expect(status()).toMatch(/waiting to place 1 file/i));
    fireEvent.blur(window); await flush();
    expect(ids(dt)).toEqual([FIXTURES.image.id]);
    touchPtr("pointerDown", screen.getByTestId(`canvas-node-${ct}`), 2, 500, 400, { altKey: true });
    touchPtr("pointerMove", rt.host, 2, 540, 400, { altKey: true });
    touchPtr("pointerUp", rt.host, 2, 540, 400, { altKey: true });
    await flush();
    expect([nodes(dt).find((n) => n.id === ct)!.left, ids(dt)]).toEqual([0, [FIXTURES.image.id, "u-held"]]);
  });
});
