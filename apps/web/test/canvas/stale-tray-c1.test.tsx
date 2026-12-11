/**
 * Canvas audit B02: a tray tile shown before another tab deleted its item. Add, a drag onto the canvas and a drop into a
 * frame read the item from the server first. A gone item is named and nothing is written, so the sync server has no
 * missing reference to refuse (a refusal resets the canvas and its undo history).
 */
import { createCanvasDoc, createFrame, getFrame, LOCAL, ops } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { itemQueryKey } from "@/canvas/CanvasNode";
import { summaryFromItem } from "@/canvas/summary";

const SIZE = { width: 1000, height: 800 };
const image = summaryFromItem(FIXTURES.image);

/** The tray lists the image; the item read answers 404 (deleted in another tab) unless `alive`. */
function stub(alive: boolean) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.startsWith("/api/items?")) return Response.json({ items: [image], pageInfo: { nextCursor: null, total: 1 } });
      if (alive && url.startsWith(`/api/items/${image.id}`)) return Response.json({ item: FIXTURES.image });
      return new Response("{}", { status: 404 });
    }),
  );
}

function renderHost(doc = createCanvasDoc()) {
  // The app's client (src/app/providers.tsx): a cached item counts as fresh for a minute.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000, refetchOnWindowFocus: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 500, y: 400, zoom: 1 }} trayOpen />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
  return { doc, client };
}

async function dragTile(toX: number, toY: number) {
  const tile = await screen.findByTestId(`canvas-tray-item-${image.id}`);
  fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 7, pointerType: "mouse" });
  fireEvent.pointerMove(window, { clientX: 300, clientY: 200, pointerId: 7 });
  fireEvent.pointerMove(window, { clientX: toX, clientY: toY, pointerId: 7 });
  fireEvent.pointerUp(window, { clientX: toX, clientY: toY, pointerId: 7 });
}

const notice = () => screen.findByTestId("canvas-error");

afterEach(() => {
  onlineManager.setOnline(true);
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

it("Add of a deleted item writes nothing and names the item", async () => {
  stub(false);
  const { doc } = renderHost();
  fireEvent.click(await screen.findByTestId(`canvas-tray-add-${image.id}`));
  expect((await notice()).textContent).toContain(`${image.title} is no longer in the library`);
  expect(ops.listItemNodes(doc)).toEqual([]);
});

it("a drag of a deleted item onto the canvas writes nothing and names the item", async () => {
  stub(false);
  const { doc } = renderHost();
  await dragTile(600, 500);
  expect((await notice()).textContent).toContain(`${image.title} is no longer in the library`);
  expect(ops.listItemNodes(doc)).toEqual([]);
});

it("a drop into a frame reads the item fresh, not from the cache", async () => {
  stub(false);
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
  const { client } = renderHost(doc);
  // The cache still holds the item from before the delete.
  client.setQueryData(itemQueryKey(image.id), FIXTURES.image);
  await dragTile(600, 500);
  expect((await notice()).textContent).toContain(`${image.title} is no longer in the library`);
  expect(getFrame(doc, frameId)).toBeTruthy();
  expect([...doc.getMap("artboards").keys()]).toEqual([frameId]);
});

it("an item still in the library is placed after the read", async () => {
  stub(true);
  const { doc } = renderHost();
  fireEvent.click(await screen.findByTestId(`canvas-tray-add-${image.id}`));
  await waitFor(() => expect(ops.listItemNodes(doc).map((n) => n.itemId)).toEqual([image.id]));
  expect(screen.queryByTestId("canvas-error")).toBeNull();
});

it("Add for a selection of a gone and a live item places the live one and still names the gone one", async () => {
  const live = summaryFromItem(FIXTURES.video);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.startsWith("/api/items?")) return Response.json({ items: [image, live], pageInfo: { nextCursor: null, total: 2 } });
      // The live item answers last, after the gone one's notice would show.
      if (url.startsWith(`/api/items/${live.id}`)) return new Promise<Response>((done) => setTimeout(() => done(Response.json({ item: FIXTURES.video })), 30));
      return new Response("{}", { status: 404 });
    }),
  );
  const { doc } = renderHost();
  fireEvent.click(await screen.findByTestId(`canvas-tray-select-${image.id}`));
  fireEvent.click(await screen.findByTestId(`canvas-tray-select-${live.id}`));
  fireEvent.click(await screen.findByTestId("canvas-tray-selection-add"));
  await waitFor(() => expect(ops.listItemNodes(doc).map((n) => n.itemId)).toEqual([live.id]));
  expect(screen.getByTestId("canvas-error").textContent).toContain(`${image.title} is no longer in the library`);
});

/**
 * Review BLOCK B02: a read of the item started before the delete (a card or the tray asked for it) is still in flight
 * when the user acts. The placement must not join it: its own read starts after the click and sees the 404.
 */
function stubInFlight() {
  let answerOld!: () => void;
  const gets: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.startsWith("/api/items?")) return Response.json({ items: [image], pageInfo: { nextCursor: null, total: 1 } });
      if (url.startsWith(`/api/items/${image.id}`)) {
        gets.push(url);
        // The first read started while the item was still there; it answers after the user's action.
        if (gets.length === 1) return new Promise<Response>((done) => (answerOld = () => done(Response.json({ item: FIXTURES.image }))));
      }
      return new Response("{}", { status: 404 });
    }),
  );
  return { gets, answerOld: () => answerOld() };
}

it("Add does not reuse a read that started before the item was deleted", async () => {
  const s = stubInFlight();
  const { doc, client } = renderHost();
  void client.fetchQuery({ queryKey: itemQueryKey(image.id), queryFn: () => fetch(`/api/items/${image.id}`).then(async (r) => (await r.json()).item ?? null), staleTime: 0 });
  await waitFor(() => expect(s.gets).toHaveLength(1));
  fireEvent.click(await screen.findByTestId(`canvas-tray-add-${image.id}`));
  s.answerOld();
  expect((await notice()).textContent).toContain(`${image.title} is no longer in the library`);
  expect(s.gets).toHaveLength(2);
  expect(ops.listItemNodes(doc)).toEqual([]);
});

it("a drop into a frame does not reuse a read that started before the item was deleted", async () => {
  const s = stubInFlight();
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
  const { client } = renderHost(doc);
  void client.fetchQuery({ queryKey: itemQueryKey(image.id), queryFn: () => fetch(`/api/items/${image.id}`).then(async (r) => (await r.json()).item ?? null), staleTime: 0 });
  await waitFor(() => expect(s.gets).toHaveLength(1));
  await dragTile(600, 500);
  s.answerOld();
  expect((await notice()).textContent).toContain(`${image.title} is no longer in the library`);
  expect(s.gets).toHaveLength(2);
  expect([...doc.getMap("artboards").keys()]).toEqual([frameId]);
});

/** Review WARN B02: offline, a placement is refused at once with a notice; nothing is placed, now or on reconnect. */
it.each([
  ["Add", () => fireEvent.click(screen.getByTestId(`canvas-tray-add-${image.id}`))],
  ["a drag onto the canvas", () => dragTile(600, 500)],
])("offline, %s places nothing, says why and writes nothing on reconnect", async (_, act) => {
  stub(true);
  const { doc } = renderHost();
  await screen.findByTestId(`canvas-tray-add-${image.id}`);
  onlineManager.setOnline(false);
  await act();
  expect((await notice()).textContent).toBe("Place: you are offline. Nothing was placed.");
  onlineManager.setOnline(true);
  await new Promise((done) => setTimeout(done, 30));
  expect(ops.listItemNodes(doc)).toEqual([]);
  expect(vi.mocked(fetch).mock.calls.filter(([u]) => String(u).startsWith(`/api/items/${image.id}`))).toEqual([]);
});

it("offline, a drop into a frame places nothing and says why", async () => {
  stub(true);
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
  renderHost(doc);
  await screen.findByTestId(`canvas-tray-add-${image.id}`);
  onlineManager.setOnline(false);
  await dragTile(600, 500);
  expect((await notice()).textContent).toBe("Drop into frame: you are offline. Nothing was placed.");
  onlineManager.setOnline(true);
  await new Promise((done) => setTimeout(done, 30));
  expect([...doc.getMap("artboards").keys()]).toEqual([frameId]);
});
