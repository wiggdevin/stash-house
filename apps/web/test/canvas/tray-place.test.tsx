import { createCanvasDoc, createFrame, getFrame, LOCAL, ops } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CanvasHost } from "@/canvas/CanvasHost";
import { itemQueryKey } from "@/canvas/CanvasNode";
import { summaryFromItem } from "@/canvas/summary";
import { hideToast, Toaster } from "@/library/Toast";
import { addPick, clearPicks, getPicks } from "@/maker/picks";
import { GROUP_PAUSE_MS, placeInGroups } from "@/tray/placement";

const assets = Array.from({ length: 32 }, (_, i) => ({ ...FIXTURES.image, id: `asset-${i}`, title: `Image ${i}` }));
const assetIds = assets.map((s) => s.id);
const image = summaryFromItem(FIXTURES.image);

afterEach(() => {
  onlineManager.setOnline(true);
  cleanup();
  hideToast();
  vi.useRealTimers();
  clearPicks("bulk");
  vi.unstubAllGlobals();
  localStorage.clear();
  delete window.stash;
});

function mountTray(doc = createCanvasDoc(), opts: { canvasId?: string; width?: number; height?: number } = {}) {
  const { canvasId = "test", width = 1000, height = 800 } = opts;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000, refetchOnWindowFocus: false } } });
  const tree = (id: string) => (
    <QueryClientProvider client={client}>
      <CanvasHost canvasId={id} doc={doc} viewportSize={{ width, height }} initialViewport={{ x: width / 2, y: height / 2, zoom: 1 }} trayOpen />
    </QueryClientProvider>
  );
  const { rerender } = render(tree(canvasId));
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => new DOMRect(0, 0, width, height);
  return { doc, client, host, placed: () => ops.listItemNodes(doc).map((n) => n.itemId), changeCanvas: () => rerender(tree("another")) };
}

async function dragTile(id: string, toX: number, toY: number) {
  const tile = await screen.findByTestId(`canvas-tray-item-${id}`);
  fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 7, pointerType: "mouse" });
  fireEvent.pointerMove(window, { clientX: 300, clientY: 200, pointerId: 7 });
  fireEvent.pointerMove(window, { clientX: toX, clientY: toY, pointerId: 7 });
  fireEvent.pointerUp(window, { clientX: toX, clientY: toY, pointerId: 7 });
}

describe("tray bulk placement", () => {
  const itemResp = (id: string) => Response.json({ item: assets.find((a) => a.id === id) });
  let reads: string[];
  let read: (id: string) => Response | Promise<Response>;

  function stubBulk() {
    reads = [];
    read = itemResp;
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input, "http://localhost");
      if (url.pathname === "/api/items") {
        const start = Number(url.searchParams.get("cursor"));
        const end = start + 12;
        return Response.json({ items: assets.slice(start, end).map(summaryFromItem), pageInfo: { total: 32, nextCursor: end < 32 ? String(end) : null } });
      }
      if (url.pathname === "/api/picks") return Response.json({ ok: true });
      if (url.pathname.startsWith("/api/items/")) { const id = url.pathname.split("/").at(-1)!; reads.push(id); return read(id); }
      return new Response("{}", { status: 404 });
    });
  }
  const selectAll = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Select all 32" }));
    await screen.findByText("32 selected");
    return screen.getByTestId("canvas-tray-selection-add");
  };
  const undo = () => fireEvent.keyDown(screen.getByTestId("canvas-host"), { key: "z", ctrlKey: true });
  const advance = async () => act(async () => { await vi.advanceTimersByTimeAsync(GROUP_PAUSE_MS + 50); });

  it("places 32 in two undoable groups, keeps phone sheet for Stop, and counts refused groups as unplaced", async () => {
    stubBulk();
    const { placed } = mountTray(createCanvasDoc(), { canvasId: "bulk", width: 390, height: 844 });
    const add = await selectAll();
    expect(screen.queryByTestId("canvas-tray-item-asset-31")).toBeNull();
    expect(screen.getByTestId("canvas-sidebar").dataset.fit).toBe("sheet");
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(add); fireEvent.click(add); });
    expect(screen.getByText("24 of 32 added")).toBeTruthy();
    expect(placed()).toEqual(assetIds.slice(0, 24));
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    await advance();
    expect(placed()).toEqual(assetIds);
    expect(screen.queryByTestId("canvas-sidebar")).toBeNull();
    undo();
    expect(placed()).toEqual(assetIds.slice(0, 24));
    undo();
    expect(placed()).toEqual([]);

    const report = vi.fn();
    expect(await placeInGroups(assets.map(summaryFromItem), new AbortController().signal, report, async () => ({ added: [], stopped: true }))).toEqual(assetIds);
    expect(report).toHaveBeenLastCalledWith({ added: 0, skipped: 0, left: 32 });
  });

  it.each(["stop", "layers", "undo", "filter"] as const)("cancels tail on %s during pause", async (action) => {
    stubBulk();
    if (action === "layers") render(<Toaster />);
    const { placed } = mountTray(createCanvasDoc(), { canvasId: "bulk", width: action === "undo" ? 1440 : 390, height: 844 });
    const add = await selectAll();
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(add); });
    if (action === "stop") await act(async () => { fireEvent.click(screen.getByTestId("canvas-tray-stop")); });
    else if (action === "layers") await act(async () => { fireEvent.click(screen.getByTestId("canvas-sidebar-tab-layers")); });
    else if (action === "undo") await act(async () => { undo(); });
    else fireEvent.click(screen.getByTestId("canvas-tray-tab-favourites"));
    await advance();
    expect(reads).not.toContain("asset-24");
    expect(placed()).toEqual(action === "undo" ? [] : assetIds.slice(0, 24));
    if (action === "stop") {
      expect(screen.getByText("24 added · 8 left")).toBeTruthy();
      await act(async () => { fireEvent.click(screen.getByTestId("canvas-tray-selection-add")); });
      expect(placed()).toEqual(assetIds);
    } else if (action === "layers") expect(screen.getByTestId("toast").textContent).toBe("Add stopped. 24 added, 8 left.");
    else if (action === "undo") expect(screen.queryByTestId("canvas-tray-stop")).toBeNull();
    else expect(screen.queryByTestId("canvas-tray-selection")).toBeNull();
  });

  it("handles skipped/404 retry, canvas switch abort, phone touch tap, partial drag guard, and pick capacity", async () => {
    stubBulk();
    addPick("bulk", { itemId: "prior", role: "background" });
    const m1 = mountTray(createCanvasDoc(), { canvasId: "bulk", width: 390, height: 844 });
    await selectAll();
    const tile = screen.getByTestId("canvas-tray-item-asset-0");
    fireEvent.pointerDown(tile, { pointerId: 1, clientX: 20, clientY: 20, button: 0 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 120, clientY: 100 });
    expect(screen.getByText(/Use Add all for this selection/)).toBeTruthy();
    expect(screen.queryByTestId("canvas-tray-selection-background")).toBeNull();
    expect(screen.getByText(/within 24 picks/)).toBeTruthy();
    expect(getPicks("bulk")).toEqual([{ itemId: "prior", role: "background" }]);

    // Canvas change drops pending group even if fetch ignores abort.
    let release!: () => void;
    read = (id) => (id === "asset-0" ? new Promise<Response>((r) => { release = () => r(itemResp(id)); }) : itemResp(id));
    fireEvent.click(screen.getByTestId("canvas-tray-selection-add"));
    m1.changeCanvas();
    await act(async () => release());
    expect(m1.placed()).toEqual([]);
    expect(screen.queryByTestId("canvas-tray-selection")).toBeNull();
    cleanup();

    // 404 + failed read retry only skipped ids.
    read = (id) => (id === "asset-0" ? new Response("{}", { status: 404 }) : id === "asset-1" ? Promise.reject(new Error("offline")) : itemResp(id));
    const m2 = mountTray(createCanvasDoc(), { canvasId: "bulk", width: 390, height: 844 });
    for (let i = 0; i < 3; i++) fireEvent.click(await screen.findByTestId(`canvas-tray-select-asset-${i}`));
    fireEvent.click(screen.getByTestId("canvas-tray-selection-add"));
    await screen.findByText("1 added · 2 skipped");
    expect(m2.placed()).toEqual(["asset-2"]);
    expect(screen.getByTestId("canvas-error").textContent).toMatch(/Image 0 is no longer.*Could not read Image 1/);
    read = itemResp;
    fireEvent.click(screen.getByTestId("canvas-tray-selection-add"));
    await waitFor(() => expect(m2.placed()).toEqual(["asset-2", "asset-0", "asset-1"]));
    cleanup();

    // Phone touch tap + pick capacity guard.
    for (let i = 0; i < 23; i++) addPick("bulk", { itemId: `existing-${i}`, role: "component" });
    const beforePicks = getPicks("bulk");
    const m3 = mountTray(createCanvasDoc(), { canvasId: "bulk", width: 390, height: 844 });
    fireEvent.click(await screen.findByTestId("canvas-tray-pick-asset-0"));
    expect(screen.getByText(/All 24 picks are in use/)).toBeTruthy();
    expect(getPicks("bulk")).toEqual(beforePicks);
    const addBtn = screen.getByTestId("canvas-tray-add-asset-0");
    expect(addBtn.className).toContain("size-11");
    expect(addBtn.className).not.toContain("opacity-0");
    fireEvent.pointerDown(addBtn, { pointerType: "touch", button: 0 });
    fireEvent.pointerUp(addBtn, { pointerType: "touch" });
    fireEvent.click(addBtn);
    await waitFor(() => expect(m3.placed()).toEqual(["asset-0"]));
    expect(screen.queryByTestId("canvas-sidebar")).toBeNull();
  });
});

describe("stale tray reads, offline guard, and deleted target frame", () => {
  const stubSingle = (alive: boolean) =>
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.startsWith("/api/items?")) return Response.json({ items: [image], pageInfo: { nextCursor: null, total: 1 } });
      if (alive && url.startsWith(`/api/items/${image.id}`)) return Response.json({ item: FIXTURES.image });
      return new Response("{}", { status: 404 });
    }));

  it.each(["add", "drag", "frame"] as const)("deleted item %s reads fresh (ignoring cache) and writes nothing", async (mode) => {
    stubSingle(false);
    const doc = createCanvasDoc();
    const frameId = mode === "frame" ? createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL) : null;
    const { client } = mountTray(doc);
    if (frameId) client.setQueryData(itemQueryKey(image.id), FIXTURES.image);
    if (mode === "add") fireEvent.click(await screen.findByTestId(`canvas-tray-add-${image.id}`));
    else await dragTile(image.id, 600, 500);
    expect((await screen.findByTestId("canvas-error")).textContent).toContain(`${image.title} is no longer in the library`);
    if (frameId) { expect(getFrame(doc, frameId)).toBeTruthy(); expect([...doc.getMap("artboards").keys()]).toEqual([frameId]); }
    else expect(ops.listItemNodes(doc)).toEqual([]);
  });

  it("places live items, keeps gone notice in mixed selection, and ignores stale in-flight reads", async () => {
    stubSingle(true);
    const m1 = mountTray();
    fireEvent.click(await screen.findByTestId(`canvas-tray-add-${image.id}`));
    await waitFor(() => expect(m1.placed()).toEqual([image.id]));
    expect(screen.queryByTestId("canvas-error")).toBeNull();
    cleanup();

    const live = summaryFromItem(FIXTURES.video);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.startsWith("/api/items?")) return Response.json({ items: [image, live], pageInfo: { nextCursor: null, total: 2 } });
      if (url.startsWith(`/api/items/${live.id}`)) return new Promise<Response>((r) => setTimeout(() => r(Response.json({ item: FIXTURES.video })), 30));
      return new Response("{}", { status: 404 });
    }));
    const m2 = mountTray();
    fireEvent.click(await screen.findByTestId(`canvas-tray-select-${image.id}`));
    fireEvent.click(await screen.findByTestId(`canvas-tray-select-${live.id}`));
    fireEvent.click(await screen.findByTestId("canvas-tray-selection-add"));
    await waitFor(() => expect(m2.placed()).toEqual([live.id]));
    expect(screen.getByTestId("canvas-error").textContent).toContain(`${image.title} is no longer in the library`);
    cleanup();

    for (const targetFrame of [false, true]) {
      let answerOld!: () => void;
      const gets: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (url: string) => {
        if (url.startsWith("/api/items?")) return Response.json({ items: [image], pageInfo: { nextCursor: null, total: 1 } });
        if (url.startsWith(`/api/items/${image.id}`)) { gets.push(url); if (gets.length === 1) return new Promise<Response>((r) => { answerOld = () => r(Response.json({ item: FIXTURES.image })); }); }
        return new Response("{}", { status: 404 });
      }));
      const doc = createCanvasDoc();
      const fid = targetFrame ? createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL) : null;
      const { client } = mountTray(doc);
      void client.fetchQuery({ queryKey: itemQueryKey(image.id), queryFn: () => fetch(`/api/items/${image.id}`).then(async (r) => (await r.json()).item ?? null), staleTime: 0 });
      await waitFor(() => expect(gets).toHaveLength(1));
      if (targetFrame) await dragTile(image.id, 600, 500);
      else fireEvent.click(await screen.findByTestId(`canvas-tray-add-${image.id}`));
      answerOld();
      expect((await screen.findByTestId("canvas-error")).textContent).toContain(`${image.title} is no longer in the library`);
      expect(gets).toHaveLength(2);
      expect([...doc.getMap("artboards").keys()]).toEqual(fid ? [fid] : []);
      cleanup();
    }
  });

  it.each(["add", "drag", "frame"] as const)("offline %s refuses immediately and writes nothing on reconnect", async (mode) => {
    stubSingle(true);
    const doc = createCanvasDoc();
    const fid = mode === "frame" ? createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL) : null;
    mountTray(doc);
    await screen.findByTestId(`canvas-tray-add-${image.id}`);
    onlineManager.setOnline(false);
    if (mode === "add") fireEvent.click(screen.getByTestId(`canvas-tray-add-${image.id}`));
    else await dragTile(image.id, 600, 500);
    expect((await screen.findByTestId("canvas-error")).textContent).toBe(mode === "frame" ? "Drop into frame: you are offline. Nothing was placed." : "Place: you are offline. Nothing was placed.");
    onlineManager.setOnline(true);
    await new Promise((r) => setTimeout(r, 30));
    expect([...doc.getMap("artboards").keys()]).toEqual(fid ? [fid] : []);
    expect(vi.mocked(fetch).mock.calls.filter(([u]) => String(u).startsWith(`/api/items/${image.id}`))).toEqual([]);
  });

  it("lands tray drop loose at drop point in one undo step when peer deletes frame mid-read", async () => {
    let answer!: () => void;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.startsWith("/api/items?")) return Response.json({ items: [image], pageInfo: { nextCursor: null, total: 1 } });
      if (url.startsWith(`/api/items/${image.id}`)) return new Promise<Response>((r) => { answer = () => r(Response.json({ item: FIXTURES.image })); });
      return new Response("{}", { status: 404 });
    }));
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const { host } = mountTray(doc);
    await dragTile(image.id, 560, 450);
    await waitFor(() => expect(answer).toBeTypeOf("function"));

    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    ops.deleteNodes(peer, [frameId], LOCAL);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)), "server");
    answer();

    await waitFor(() => expect(ops.listItemNodes(doc).map((n) => n.itemId)).toEqual([image.id]));
    const card = ops.listItemNodes(doc)[0]!;
    expect(card.parentId ?? null).toBeNull();
    expect([card.left, card.top]).toEqual([60, 50]);
    expect(screen.getByTestId("canvas-error").textContent).toMatch(/frame was deleted/i);
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(ops.listItemNodes(doc)).toEqual([]);
  });
});
