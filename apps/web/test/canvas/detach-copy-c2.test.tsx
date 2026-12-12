/**
 * Canvas audit W07: a detached palette or prompt keeps a canvas-owned copy. Detach used to move the part only: it
 * still drew the source item, so a later change to the item (or a library refresh) changed it or left a placeholder.
 */
import { createCanvasDoc, LOCAL, ops } from "@stash/doc";
import type { StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { itemQueryKey } from "@/canvas/CanvasNode";
import { moreTool } from "./more-tool";

const SIZE = { width: 1000, height: 800 };
const kit = FIXTURES["design-kit"];
const withPalette = (hex: string) => ({ ...kit, payload: { ...kit.payload, palette: [{ name: "Ink", hex, role: "text", usage: null }] } }) as StashItem;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

function setup() {
  let current: StashItem | null = withPalette("#0A1224");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => (url.startsWith(`/api/items/${kit.id}`) && current ? Response.json({ item: current }) : new Response("{}", { status: 404 }))),
  );
  const doc = createCanvasDoc();
  const node = ops.placeItem(doc, { itemId: kit.id, itemKind: "design-kit", x: 0, y: 0, width: 320, height: 240, parts: ["palette"], cache: { title: kit.title } }, LOCAL);
  const [part] = ops.explode(doc, node, LOCAL);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 500, y: 400, zoom: 1 }} />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
  return { doc, client, part: part!, host, setItem: (i: StashItem | null) => (current = i) };
}

const detached = (doc: ReturnType<typeof createCanvasDoc>) => ops.listItemNodes(doc).find((n) => n.detachedFrom);

it("a detached palette keeps its swatches when the source item changes", async () => {
  const { doc, client, part, setItem } = setup();
  await waitFor(() => expect(screen.getByTestId(`canvas-node-${part}`).textContent).toContain("#0A1224"));
  fireEvent.keyDown(screen.getByTestId(`canvas-node-${part}`), { key: "Enter" });
  fireEvent.click(moreTool("canvas-tool-detach"));
  await waitFor(() => expect(detached(doc)).toBeTruthy());
  const copy = detached(doc)!;
  expect(copy.embedded).toEqual({ palette: [{ name: "Ink", hex: "#0A1224", role: "text", usage: null }] });

  // The library item changes after the detach: the copy does not follow it.
  const changed = withPalette("#FF00FF");
  setItem(changed);
  client.setQueryData(itemQueryKey(kit.id), changed);
  await waitFor(() => expect(screen.getByTestId(`canvas-node-${copy.id}`)).toBeTruthy());
  expect(screen.getByTestId(`canvas-node-${copy.id}`).textContent).toContain("#0A1224");
  expect(screen.getByTestId(`canvas-node-${copy.id}`).textContent).not.toContain("#FF00FF");

  // Gone from the library: the copy still draws its swatches, not a placeholder.
  setItem(null);
  client.setQueryData(itemQueryKey(kit.id), null);
  await waitFor(() => expect(screen.getByTestId(`canvas-node-${copy.id}`).textContent).toContain("#0A1224"));
});

it("Detach of a part whose item is gone writes nothing and says so", async () => {
  const { doc, part, setItem } = setup();
  await waitFor(() => expect(screen.getByTestId(`canvas-node-${part}`).textContent).toContain("#0A1224"));
  setItem(null);
  fireEvent.keyDown(screen.getByTestId(`canvas-node-${part}`), { key: "Enter" });
  fireEvent.click(moreTool("canvas-tool-detach"));
  await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toMatch(/Detach: .*no longer in the library/));
  expect(detached(doc)).toBeUndefined();
});

it("a peer's malformed copy is not drawn", async () => {
  const { doc, part } = setup();
  await waitFor(() => expect(screen.getByTestId(`canvas-node-${part}`).textContent).toContain("#0A1224"));
  // A peer's write the detach op would refuse (C2 review WARN 5), so it is written raw, as a peer could.
  const id = ops.detach(doc, part, "server");
  doc.transact(() => (doc.getMap("artboards").get(id) as unknown as Map<string, unknown>).set("embedded", { palette: [{ hex: 42 }] }), "server");
  // Not the bad value: the part falls back to the source item.
  await waitFor(() => expect(screen.getByTestId(`canvas-node-${id}`).textContent).toContain("#0A1224"));
});
