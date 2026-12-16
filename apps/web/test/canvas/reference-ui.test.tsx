import { addLayer, addText, createFrame, frameChildren, renameGroup, setLocked, createCanvasDoc, groupNodes, listFrames, listGroups, LOCAL, ops, setGroup, setReference, ungroup } from "@stash/doc";
import { REFERENCE_NOTE_MAX, REFERENCE_ROLES, type ItemKind } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { moreTool } from "./more-tool";
import { CanvasHost } from "@/canvas/CanvasHost";
import { setFrameBuiltView } from "@/maker/site/frame-view";
import { __resetInteract, getActivePreview } from "@/maker/site/interact";
import { siteKey } from "@/maker/site/useSite";
import { summaryFromItem } from "@/canvas/summary";

const place = (doc: ReturnType<typeof createCanvasDoc>, x: number, kind: ItemKind = "image") =>
  ops.placeItem(doc, { itemId: `study-${x}`, itemKind: kind, x, y: 0, width: 100, height: 100, cache: { title: `Study ${x}` } }, LOCAL);

function mount(doc: ReturnType<typeof createCanvasDoc>, width = 1000,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="studies" doc={doc} viewportSize={{ width, height: 800 }} initialViewport={{ x: width / 2, y: 400, zoom: 1 }} />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => new DOMRect(0, 0, width, 800);
  return host;
}
const button = (name: string) => screen.getByRole("button", { name });
const card = (id: string) => screen.getByTestId(`canvas-node-${id}`);
const title = () => screen.getByRole("textbox", { name: "Group title" });
const rename = (value: string) => {
  fireEvent.change(title(), { target: { value } });
  fireEvent.keyDown(title(), { key: "Enter" });
};
const note = () => screen.getByRole("textbox", { name: "Reference note" });

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const item = FIXTURES.image;
    if (url.endsWith("/api/items/" + item.id)) return Response.json({ item });
    if (url.includes("/api/items?")) return Response.json({ items: [summaryFromItem(item)], pageInfo: { total: 1, nextCursor: null } });
    return new Response(null, { status: 404 });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

it.each(["video", "gif", "image", "palette"] as const)("double click edits a %s placement, Escape cancels and Clear removes both fields", async (kind) => {
  const doc = createCanvasDoc(), id = place(doc, 0, kind);
  mount(doc);
  fireEvent.doubleClick(card(id));
  expect(note().getAttribute("maxlength")).toBe(String(REFERENCE_NOTE_MAX));
  expect(screen.getAllByRole("option")).toHaveLength(REFERENCE_ROLES.length + 1);
  fireEvent.change(note(), { target: { value: "  Bold peaks  " } });
  fireEvent.change(screen.getByRole("combobox", { name: "Role" }), { target: { value: "chart" } });
  fireEvent.click(button("Save"));
  expect(ops.listItemNodes(doc)[0]).toMatchObject({ referenceNote: "Bold peaks", referenceRole: "chart" });
  const pin = button("Edit reference for Study 0");
  expect(card(id).contains(pin)).toBe(true);
  fireEvent.click(pin);
  expect((note() as HTMLTextAreaElement).value).toBe("Bold peaks");
  fireEvent.change(note(), { target: { value: "Discard" } });
  fireEvent.keyDown(note(), { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(ops.listItemNodes(doc)[0]!.referenceNote).toBe("Bold peaks");
  fireEvent.click(pin);
  fireEvent.click(button("Clear"));
  expect(screen.queryByRole("button", { name: /Edit reference/ })).toBeNull();
  expect(ops.listItemNodes(doc)[0]!.referenceRole).toBeUndefined();
});

it("shows a role-only pin on a live update and protects a peer's new note from a stale draft", () => {
  const doc = createCanvasDoc(), id = place(doc, 0);
  mount(doc);
  act(() => { setReference(doc, id, { referenceRole: "motion" }, "agent:peer"); });
  fireEvent.click(button("Edit reference for Study 0"));
  act(() => { setReference(doc, id, { referenceNote: "Peer" }, "agent:peer"); });
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  expect(screen.getByText(/reference changed/)).toBeTruthy();
});

it("marquees two cards, groups with the shortcut, renames in place and ungroups", () => {
  const doc = createCanvasDoc(), a = place(doc, -250), b = place(doc, -100);
  place(doc, 300);
  const host = mount(doc);
  fireEvent.pointerDown(host, { button: 0, pointerId: 1, clientX: 100, clientY: 300 });
  fireEvent.pointerMove(host, { pointerId: 1, clientX: 460, clientY: 520 });
  fireEvent.pointerUp(host, { pointerId: 1 });
  fireEvent.keyDown(host, { key: "g", ctrlKey: true });
  expect(title()).toBe(document.activeElement);
  rename("Motion");
  expect(listGroups(doc)[0]).toMatchObject({ name: "Motion", memberIds: [a, b] });
  fireEvent.click(button("Rename group Motion"));
  rename("Waveforms");
  fireEvent.click(button("Ungroup Waveforms"));
  expect(listGroups(doc)).toEqual([]);
  expect(ops.listItemNodes(doc)).toHaveLength(3);
});

it("moves freely, joins another group, undoes the transfer in one step and leaves on an outside drop", () => {
  const doc = createCanvasDoc(), a = place(doc, -300), b = place(doc, -100), c = place(doc, 300);
  const first = groupNodes(doc, [a, b], "A", LOCAL), second = groupNodes(doc, [c], "B", LOCAL);
  const host = mount(doc);
  const drag = (start: number, end: number) => {
    fireEvent.pointerDown(card(a), { button: 0, pointerId: 1, clientX: start, clientY: 400 });
    fireEvent.pointerMove(host, { pointerId: 1, clientX: end, clientY: 400 });
    fireEvent.pointerUp(host, { pointerId: 1, clientX: end, clientY: 400 });
  };
  drag(200, 160);
  expect(listGroups(doc)[0]!.bounds.width).toBe(420);
  drag(160, 730);
  expect(listGroups(doc).find((g) => g.id === second)?.memberIds).toContain(a);
  expect(listGroups(doc)[0]!.bounds.width).toBe(180);
  fireEvent.keyDown(host, { key: "z", metaKey: true });
  expect(ops.listItemNodes(doc).find((n) => n.id === a)).toMatchObject({ left: -340, parentId: first });
  drag(160, 600);
  expect(ops.listItemNodes(doc).find((n) => n.id === a)?.parentId).toBeNull();
  drag(600, 750);
  fireEvent.click(button("Remove from group"));
  expect(listGroups(doc)[1]!.memberIds).toEqual([c]);
});

it("opens the note and groups with touch taps at 390 without a modifier", () => {
  const doc = createCanvasDoc(), a = place(doc, -70), b = place(doc, 70);
  const host = mount(doc, 390);
  const tap = (id: string) => {
    fireEvent.pointerDown(card(id), { button: 0, pointerType: "touch", pointerId: 4 });
    fireEvent.pointerUp(host, { pointerType: "touch", pointerId: 4 });
  };
  tap(a);
  fireEvent.click(button("Note"));
  fireEvent.click(button("Cancel"));
  fireEvent.click(button("Select"));
  tap(b);
  fireEvent.click(button("Group"));
  rename("References");
  expect(listGroups(doc)[0]).toMatchObject({ name: "References", memberIds: [a, b] });
});

it("replaces the selected item from the library without losing membership or the reference", async () => {
  const doc = createCanvasDoc(), id = place(doc, 0);
  const parentId = groupNodes(doc, [id], "A", LOCAL);
  setReference(doc, id, { referenceNote: "Keep" }, LOCAL);
  mount(doc);
  fireEvent.keyDown(card(id), { key: "Enter" });
  fireEvent.click(button("Replace item"));
  fireEvent.click(await screen.findByText(FIXTURES.image.title));
  await waitFor(() => expect(ops.listItemNodes(doc)[0]).toMatchObject({ id, itemId: FIXTURES.image.id, parentId, referenceNote: "Keep" }));
});

it("leaves an emptied group at the original position when its last member is dragged away", () => {
  const doc = createCanvasDoc(), id = place(doc, 0);
  groupNodes(doc, [id], "Keep here", LOCAL);
  const original = listGroups(doc)[0]!.bounds;
  const host = mount(doc);
  fireEvent.pointerDown(card(id), { button: 0, pointerId: 1, clientX: 500, clientY: 400 });
  fireEvent.pointerMove(host, { pointerId: 1, clientX: 850, clientY: 400 });
  fireEvent.pointerUp(host, { pointerId: 1, clientX: 850, clientY: 400 });
  expect(listGroups(doc)[0]).toMatchObject({ bounds: original, memberIds: [] });
});

it("Make motion accepts a card added by a peer as its group was dissolved", async () => {
  const doc = createCanvasDoc();
  const id = ops.placeItem(doc, { itemId: FIXTURES.image.id, itemKind: "image", x: 0, y: 0, cache: { title: "Test" } }, LOCAL);
  const g = groupNodes(doc, [place(doc, -300)], "Former", LOCAL);
  const peer = createCanvasDoc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  setGroup(peer, [id], g, LOCAL);
  ungroup(doc, g, LOCAL);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
  peer.destroy();
  expect(ops.listItemNodes(doc).find((n) => n.id === id)?.parentId).toBe(g);
  mount(doc);
  fireEvent.keyDown(card(id), { key: "Enter" });
  fireEvent.click(moreTool("canvas-tool-motion"));
  await waitFor(() => expect(listFrames(doc)).toHaveLength(1));
});

it("W1: blurring an unedited title keeps a peer rename, even after re-opening", () => {
  const doc = createCanvasDoc();
  const g = groupNodes(doc, [place(doc, 0)], "Old", LOCAL);
  mount(doc);
  fireEvent.click(button("Rename group Old"));
  act(() => renameGroup(doc, g, "Peer", "agent:peer"));
  fireEvent.blur(title());
  expect(listGroups(doc)[0]!.name).toBe("Peer");
  fireEvent.click(button("Rename group Peer"));
  rename("Revised");
  fireEvent.click(button("Rename group Revised"));
  act(() => renameGroup(doc, g, "Peer again", "agent:peer"));
  fireEvent.blur(title());
  expect(listGroups(doc)[0]!.name).toBe("Peer again");
});

function dragCards(host: HTMLElement, ids: string[], from: number, to: number) {
  ids.forEach((id, i) => fireEvent.keyDown(card(id), { key: "Enter", shiftKey: i > 0 }));
  fireEvent.pointerDown(card(ids[0]!), { button: 0, pointerId: 3, clientX: from, clientY: 400 });
  fireEvent.pointerMove(host, { pointerId: 3, clientX: to, clientY: 400 });
  const highlight = document.querySelector('[data-testid^="reference-group-"].bg-brand\\/10')?.getAttribute("data-testid");
  fireEvent.pointerUp(host, { pointerId: 3, clientX: to, clientY: 400 });
  return highlight;
}

it("W2: highlights and joins every dragged card, preserves the empty source and undoes together", () => {
  const doc = createCanvasDoc(), a = place(doc, -300), b = place(doc, -150), c = place(doc, 300);
  groupNodes(doc, [a, b], "Old", LOCAL);
  const g = groupNodes(doc, [c], "New", LOCAL);
  const original = listGroups(doc);
  const host = mount(doc);
  const highlight = dragCards(host, [a, b], 200, 760);
  expect(listGroups(doc)[1]!.memberIds).toEqual(expect.arrayContaining([a, b, c]));
  expect(highlight).toBe("reference-group-" + g);
  expect(listGroups(doc)[0]!.bounds).toEqual(original[0]!.bounds);
  fireEvent.keyDown(host, { key: "z", ctrlKey: true });
  expect(listGroups(doc)).toEqual(original);
});

function kitPart(doc: ReturnType<typeof createCanvasDoc>) {
  const kit = ops.placeItem(doc, { itemId: "kit", itemKind: "design-kit", x: -400, y: 0,
    width: 100, height: 100, parts: ["palette"], cache: { title: "Kit" } }, LOCAL);
  return ops.explode(doc, kit, LOCAL)[0]!;
}

it("W2: an attached part stays with its item and the other moved card joins with a plain notice", () => {
  const doc = createCanvasDoc(), part = kitPart(doc), a = place(doc, -50);
  groupNodes(doc, [place(doc, 300)], "New", LOCAL);
  const host = mount(doc);
  dragCards(host, [a, part], 450, 750);
  expect(listGroups(doc)[0]!.memberIds).toContain(a);
  expect(listGroups(doc)[0]!.memberIds).not.toContain(part);
  expect(screen.getByTestId("canvas-error").textContent).toMatch(/attached part/i);
  expect(screen.getByTestId("canvas-error").textContent).not.toContain(part);
});

it("W3: a locked destination does not highlight or cancel a free move", () => {
  const doc = createCanvasDoc(), a = place(doc, -300);
  const g = groupNodes(doc, [place(doc, 300)], "Locked", LOCAL);
  setLocked(doc, [g], true, LOCAL);
  const host = mount(doc);
  const highlight = dragCards(host, [a], 200, 760);
  expect(ops.listItemNodes(doc).find((n) => n.id === a)).toMatchObject({ left: 260, parentId: null });
  expect(highlight).toBeUndefined();
  expect(screen.queryByTestId("canvas-error")).toBeNull();
});

it.each(["image", "video"] as const)("W4: edit and reopen a framed %s reference without taking text double-click", (kind) => {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
  const id = addLayer(doc, { frameId, name: "Hero", itemId: "hero", itemKind: kind, mediaKind: kind,
    media: { root: "library", path: kind === "image" ? "hero.png" : "hero.mp4" }, width: 300, height: 200 }, LOCAL);
  const textId = addText(doc, { frameId, text: "Headline", width: 300, height: 60 }, LOCAL);
  mount(doc);
  const layer = screen.getByTestId("maker-node-" + id);
  fireEvent.doubleClick(layer);
  fireEvent.change(note(), { target: { value: "Soft shadows" } });
  fireEvent.change(screen.getByRole("combobox", { name: "Role" }), { target: { value: "branding" } });
  fireEvent.click(button("Save"));
  expect(frameChildren(doc, frameId).find(n => n.id === id)).toMatchObject({ referenceNote: "Soft shadows", referenceRole: "branding" });
  expect(layer.getAttribute("aria-label")).toMatch(/branding/i);
  fireEvent.click(button("Edit reference for Hero"));
  expect((note() as HTMLTextAreaElement).value).toBe("Soft shadows");
  fireEvent.click(button("Cancel"));
  fireEvent.doubleClick(screen.getByTestId("maker-node-" + textId));
  expect(screen.getByTestId("maker-text-editor-" + textId)).toBeTruthy();
  expect(screen.queryByRole("dialog", { name: "Reference note" })).toBeNull();
});

it("names the card role and the pin's edit action", () => {
  const doc = createCanvasDoc(), id = place(doc, 0);
  setReference(doc, id, { referenceRole: "branding" }, LOCAL);
  mount(doc);
  expect(card(id).getAttribute("aria-label")).toMatch(/branding/i);
  expect(button("Edit reference for Study 0")).toBeTruthy();
});

it("keeps a conflicting draft available to copy without writing over the peer", async () => {
  const doc = createCanvasDoc(), id = place(doc, 0);
  mount(doc);
  fireEvent.doubleClick(card(id));
  fireEvent.change(note(), { target: { value: "My draft" } });
  act(() => { setReference(doc, id, { referenceNote: "Peer note" }, "agent:peer"); });
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    fireEvent.click(button("Copy draft"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("My draft"));
    expect(ops.listItemNodes(doc)[0]!.referenceNote).toBe("Peer note");
  } finally {
    Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("explains why Remove from group cannot separate an attached part", () => {
  const doc = createCanvasDoc(), part = kitPart(doc), a = place(doc, 300);
  groupNodes(doc, [a], "Hero", LOCAL);
  mount(doc);
  fireEvent.keyDown(card(a), { key: "Enter" });
  fireEvent.keyDown(card(part), { key: "Enter", shiftKey: true });
  expect(screen.getByText(/Remove from group.*attached part/i)).toBeTruthy();
  expect((button("Remove from group") as HTMLButtonElement).disabled).toBe(true);
});

it("W4: routes captured double-clicks to the pressed layer and preserves frame text editing", () => {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
  const id = addLayer(doc, { frameId, name: "Cover", itemId: "cover", itemKind: "image", mediaKind: "image",
    media: { root: "library", path: "cover.png" }, width: 300, height: 200 }, LOCAL);
  const textId = addText(doc, { frameId, text: "Title", width: 300, height: 60 }, LOCAL);
  const host = mount(doc, 390);
  const press = (key: string) => {
    fireEvent.pointerDown(screen.getByTestId("maker-node-" + key), { pointerId: 1, button: 0 });
    fireEvent.pointerUp(host, { pointerId: 1, button: 0 });
  };
  press(id);
  fireEvent.click(button("Note"));
  expect(note()).toBeTruthy();
  fireEvent.click(button("Cancel"));
  press(id);
  fireEvent.doubleClick(host);
  expect(note()).toBeTruthy();
  fireEvent.click(button("Cancel"));
  press(textId);
  fireEvent.doubleClick(host);
  expect(screen.getByTestId("maker-text-editor-" + textId)).toBeTruthy();
  expect(screen.queryByRole("dialog", { name: "Reference note" })).toBeNull();
});

it("W4: a built site covers media pins and keeps its preview double-click", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const doc = createCanvasDoc(), makeId = "m_" + "a".repeat(32);
  const frameId = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0, makeId }, LOCAL);
  const id = addLayer(doc, { frameId, name: "Hero", itemId: "hero", itemKind: "image", mediaKind: "image",
    media: { root: "library", path: "hero.png" }, width: 300, height: 200 }, LOCAL);
  setReference(doc, id, { referenceRole: "layout" }, LOCAL);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(siteKey(makeId), { makeId, canvasId: "studies", frameId, rev: 1, title: "Sample",
    pages: [{ path: "index", file: "index.html", title: "Home" }], versions: [], spec: null, lastExport: null });
  mount(doc, 1000, client);
  expect(button("Edit reference for Hero")).toBeTruthy();
  try {
    act(() => setFrameBuiltView(frameId, true));
    expect(screen.queryByRole("button", { name: "Edit reference for Hero" })).toBeNull();
    fireEvent.doubleClick(screen.getByTestId("maker-frame-built-" + frameId));
    expect(getActivePreview()).toMatchObject({ frameId, page: "index" });
    expect(screen.queryByRole("dialog", { name: "Reference note" })).toBeNull();
  } finally {
    act(() => { __resetInteract(); setFrameBuiltView(frameId, false); });
  }
});
