import { createCanvasDoc, ops } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { summaryFromItem } from "@/canvas/summary";
import { hideToast, Toaster } from "@/library/Toast";
import { addPick, clearPicks, getPicks } from "@/maker/picks";
import { GROUP_PAUSE_MS, placeInGroups } from "@/tray/placement";

const assets = Array.from({ length: 32 }, (_, i) => ({ ...FIXTURES.image, id: `asset-${i}`, title: `Image ${i}` }));
const ids = assets.map((s) => s.id);
const reads: string[] = [];
const item = (id: string) => Response.json({ item: assets.find((a) => a.id === id) });
let read: (id: string) => Response | Promise<Response>;

beforeEach(() => {
  localStorage.clear();
  clearPicks("bulk");
  reads.length = 0;
  read = item;
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input, "http://localhost");
    if (url.pathname === "/api/items") {
      const start = Number(url.searchParams.get("cursor"));
      const end = start + 12;
      return Response.json({
        items: assets.slice(start, end).map(summaryFromItem),
        pageInfo: { total: 32, nextCursor: end < 32 ? String(end) : null },
      });
    }
    if (url.pathname.startsWith("/api/items/")) {
      const id = url.pathname.split("/").at(-1)!;
      reads.push(id);
      return read(id);
    }
    return new Response("{}", { status: 404 });
  });
});

afterEach(() => {
  cleanup();
  hideToast();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete window.stash;
});

function mount(width = 390) {
  const doc = createCanvasDoc();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  const tree = (canvasId: string) => (
    <QueryClientProvider client={client}>
      <CanvasHost canvasId={canvasId} doc={doc} viewportSize={{ width, height: 844 }} initialViewport={{ x: width / 2, y: 422, zoom: 1 }} trayOpen />
    </QueryClientProvider>
  );
  const { rerender } = render(tree("bulk"));
  return { placed: () => ops.listItemNodes(doc).map((n) => n.itemId), changeCanvas: () => rerender(tree("another")) };
}

async function selectAll() {
  fireEvent.click(await screen.findByRole("button", { name: "Select all 32" }));
  await screen.findByText("32 selected");
  return screen.getByTestId("canvas-tray-selection-add");
}

const undo = () => fireEvent.keyDown(screen.getByTestId("canvas-host"), { key: "z", ctrlKey: true });
const advance = async () => act(async () => { await vi.advanceTimersByTimeAsync(GROUP_PAUSE_MS + 50); });

it("places all 32 in order once, keeps the phone sheet for Stop and undoes each group separately", async () => {
  const { placed } = mount();
  const add = await selectAll();
  expect(screen.queryByTestId("canvas-tray-item-asset-31")).toBeNull();
  expect(screen.getByTestId("canvas-sidebar").dataset.fit).toBe("sheet");
  vi.useFakeTimers();
  await act(async () => {
    fireEvent.click(add);
    fireEvent.click(add);
  });
  expect(screen.getByText("24 of 32 added")).toBeTruthy();
  expect(placed()).toEqual(ids.slice(0, 24));
  expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
  await advance();
  expect(placed()).toEqual(ids);
  expect(screen.queryByTestId("canvas-sidebar")).toBeNull();
  undo();
  expect(placed()).toEqual(ids.slice(0, 24));
  undo();
  expect(placed()).toEqual([]);
});

it("stops after 24 and leaves only the eight unplaced items selected for resume", async () => {
  const { placed } = mount();
  const add = await selectAll();
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(add); });
  await act(async () => { fireEvent.click(screen.getByTestId("canvas-tray-stop")); });
  await advance();
  expect(placed()).toEqual(ids.slice(0, 24));
  expect(reads).not.toContain("asset-24");
  expect(screen.getByText("24 added · 8 left")).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByTestId("canvas-tray-selection-add")); });
  expect(placed()).toEqual(ids);
});

it("reports what was left when switching to Layers during the pause", async () => {
  render(<Toaster />);
  const { placed } = mount();
  const add = await selectAll();
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(add); });
  await act(async () => { fireEvent.click(screen.getByTestId("canvas-sidebar-tab-layers")); });
  await advance();
  expect(placed()).toEqual(ids.slice(0, 24));
  expect(reads).not.toContain("asset-24");
  expect(screen.getByTestId("toast").textContent).toBe("Add stopped. 24 added, 8 left.");
});

it("counts a refused group as unplaced rather than skipped", async () => {
  const report = vi.fn();
  const remaining = await placeInGroups(assets.map(summaryFromItem), new AbortController().signal, report,
    async () => ({ added: [], stopped: true }));
  expect(remaining).toEqual(ids);
  expect(report).toHaveBeenLastCalledWith({ added: 0, skipped: 0, left: 32 });
});

it("does not start a partial drag or silently evict maker picks", async () => {
  addPick("bulk", { itemId: "prior", role: "background" });
  mount();
  await selectAll();
  const tile = screen.getByTestId("canvas-tray-item-asset-0");
  fireEvent.pointerDown(tile, { pointerId: 1, clientX: 20, clientY: 20, button: 0 });
  fireEvent.pointerMove(window, { pointerId: 1, clientX: 120, clientY: 100 });
  expect(screen.getByText(/Use Add all for this selection/)).toBeTruthy();
  expect(screen.queryByTestId("canvas-tray-selection-background")).toBeNull();
  expect(screen.getByText(/within 24 picks/)).toBeTruthy();
  expect(getPicks("bulk")).toEqual([{ itemId: "prior", role: "background" }]);
});

it("places live items despite a 404 and a failed read and retries only skipped ids", async () => {
  const { placed } = mount();
  read = (id) => id === "asset-0" ? new Response("{}", { status: 404 }) : id === "asset-1" ? Promise.reject(new Error("offline")) : item(id);
  for (let i = 0; i < 3; i++) fireEvent.click(await screen.findByTestId(`canvas-tray-select-asset-${i}`));
  fireEvent.click(screen.getByTestId("canvas-tray-selection-add"));
  await screen.findByText("1 added · 2 skipped");
  expect(placed()).toEqual(["asset-2"]);
  expect(screen.getByTestId("canvas-error").textContent).toMatch(/Image 0 is no longer.*Could not read Image 1/);
  read = item;
  fireEvent.click(screen.getByTestId("canvas-tray-selection-add"));
  await waitFor(() => expect(placed()).toEqual(["asset-2", "asset-0", "asset-1"]));
});

it("drops a pending group on canvas change even if the fetch ignores abort", async () => {
  const { placed, changeCanvas } = mount();
  let release!: () => void;
  read = (id) => id === "asset-0" ? new Promise<Response>((resolve) => { release = () => resolve(item(id)); }) : item(id);
  fireEvent.click(await selectAll());
  changeCanvas();
  await act(async () => release());
  expect(placed()).toEqual([]);
  expect(screen.queryByTestId("canvas-tray-selection")).toBeNull();
});

it("keeps phone Add visible without hover and handles a touch tap once", async () => {
  const { placed } = mount();
  const add = await screen.findByTestId("canvas-tray-add-asset-0");
  expect(add.className).toContain("size-11");
  expect(add.className).not.toContain("opacity-0");
  fireEvent.pointerDown(add, { pointerType: "touch", button: 0 });
  fireEvent.pointerUp(add, { pointerType: "touch" });
  fireEvent.click(add);
  await waitFor(() => expect(placed()).toEqual(["asset-0"]));
  expect(screen.queryByTestId("canvas-sidebar")).toBeNull();
});

it("undo during the pause cancels the tail instead of placing eight unexpected cards", async () => {
  const { placed } = mount(1440);
  const add = await selectAll();
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(add); });
  expect(placed()).toEqual(ids.slice(0, 24));
  await act(async () => { undo(); });
  await advance();
  expect(placed()).toEqual([]);
  expect(reads).not.toContain("asset-24");
  expect(screen.queryByTestId("canvas-tray-stop")).toBeNull();
});

it("changing filters during the pause leaves completed cards alone and never starts the tail", async () => {
  const { placed } = mount();
  const add = await selectAll();
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(add); });
  fireEvent.click(screen.getByTestId("canvas-tray-tab-favourites"));
  await advance();
  expect(placed()).toEqual(ids.slice(0, 24));
  expect(reads).not.toContain("asset-24");
  expect(screen.queryByTestId("canvas-tray-selection")).toBeNull();
});

it("an individual pick at capacity leaves all previous picks intact", async () => {
  for (let i = 0; i < 24; i++) addPick("bulk", { itemId: `existing-${i}`, role: "component" });
  const before = getPicks("bulk");
  mount();
  fireEvent.click(await screen.findByTestId("canvas-tray-pick-asset-0"));
  expect(screen.getByText(/All 24 picks are in use/)).toBeTruthy();
  expect(getPicks("bulk")).toEqual(before);
});
