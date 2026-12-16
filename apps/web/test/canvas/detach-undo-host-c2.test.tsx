/**
 * C2 review BLOCK 1, through the host: this tab detaches a palette with the Detach tool while a peer detaches the same
 * part, and the peer's copy wins the key. Cmd+Z used to restore the attachment beside the peer's copy (the first step
 * of the [1,1] -> [0,1] -> [0,0] loss). The host's undo guard now refuses it and says why; nothing changes.
 */
import { createCanvasDoc, LOCAL, ops, partsOf } from "@stash/doc";
import type { StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CanvasHost } from "@/canvas/CanvasHost";
import { moreTool } from "./more-tool";

const SIZE = { width: 1000, height: 800 };
const kit = FIXTURES["design-kit"];
const item = { ...kit, payload: { ...kit.payload, palette: [{ name: "Ink", hex: "#0A1224", role: "text", usage: null }] } } as StashItem;
const pull = (to: Y.Doc, from: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), "server");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

it("refuses a concurrent detach undo and lets the next Undo reach the preceding note", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.startsWith(`/api/items/${kit.id}`) ? Response.json({ item }) : new Response("{}", { status: 404 }))));
  const doc = createCanvasDoc();
  doc.clientID = 10;
  const parent = ops.placeItem(doc, { itemId: kit.id, itemKind: "design-kit", x: 0, y: 0, width: 320, height: 240, parts: ["palette"], cache: { title: kit.title } }, LOCAL);
  const [part] = ops.explode(doc, parent, LOCAL);
  const peer = new Y.Doc();
  peer.clientID = 20; // the higher client id wins the shared copy key
  pull(peer, doc);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 500, y: 400, zoom: 1 }} />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  await waitFor(() => expect(screen.getByTestId(`canvas-node-${part}`).textContent).toContain("#0A1224"));
  fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
  fireEvent.click(screen.getByRole("menuitem", { name: "Add note card" }));
  expect(screen.getByRole("group", { name: "Note" })).toBeTruthy();
  fireEvent.keyDown(screen.getByTestId(`canvas-node-${part}`), { key: "Enter" });
  fireEvent.click(moreTool("canvas-tool-detach"));
  await waitFor(() => expect(partsOf(doc, parent!)).toHaveLength(0));
  ops.detach(peer, part!, LOCAL, { palette: [{ name: "Peer", hex: "#222222", role: null, usage: null }] });
  pull(doc, peer);
  pull(peer, doc);
  const copies = () => ops.listItemNodes(doc).filter((n) => n.detachedFrom);
  expect(copies()).toHaveLength(1);
  expect(copies()[0]!.embedded).toEqual({ palette: [{ name: "Peer", hex: "#222222", role: null, usage: null }] });

  fireEvent.keyDown(host, { key: "z", metaKey: true });
  await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toMatch(/^Undo: someone else detached this part/));
  expect(partsOf(doc, parent!)).toHaveLength(0);
  expect(copies()).toHaveLength(1);
  fireEvent.keyDown(host, { key: "z", metaKey: true });
  expect(screen.queryAllByRole("group", { name: "Note" })).toHaveLength(0);
  expect(copies()).toHaveLength(1);
  expect(partsOf(doc, parent)).toHaveLength(0);
  fireEvent.keyDown(host, { key: "z", metaKey: true, shiftKey: true });
  expect(screen.getByRole("group", { name: "Note" })).toBeTruthy();
  expect(copies()).toHaveLength(1);
});
