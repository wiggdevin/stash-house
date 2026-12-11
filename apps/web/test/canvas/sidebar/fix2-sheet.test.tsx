/**
 * W2-4a fix batch 2. R3: the sidebar shortcut does nothing from inside a modal or popover other than the dock and the
 * sidebar (the app flow player, an estimate confirm), nor for keyCode 229 (an IME). R5: a sidebar that becomes a sheet
 * by a resize takes focus, and host keys do not reach the canvas while it shows. The sheet closes on any action that
 * needs the canvas: an asset add, an Assets drag once it starts, a chat pick or New chat (also in a wide sheet beside
 * a pinned dock).
 */
import { addText, createCanvasDoc, createFrame, getFrame, joinMake, LOCAL, ops, setFrameMake } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores, getSession } from "@/agent-ui/store";
import { EstimateConfirm } from "@/agent-ui/EstimateConfirm";
import { summaryFromItem } from "@/canvas/summary";
import { SIDEBAR_KEY } from "@/canvas/sidebar/state";
import { appPlayer } from "@/maker/app/player-store";
import { estimateOf, json, mockFetch } from "../../agent/ui/helpers";
import { dock, installGeometry, pinDock, removeGeometry, renderHost, setWindow, sidebar } from "./fix2-host";

const mac = () => /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const shortcut = (el: Element | Window, extra: Record<string, unknown> = {}) =>
  fireEvent.keyDown(el, { key: "\\", code: "Backslash", ...(mac() ? { metaKey: true } : { ctrlKey: true }), ...extra });
const store = (s: { open: boolean; tab: string; pinned: boolean }) => localStorage.setItem(SIDEBAR_KEY, JSON.stringify(s));
const image = summaryFromItem(FIXTURES.image);
const A = `c_${"a".repeat(32)}`;
const B = `c_${"b".repeat(32)}`;
const conv = (id: string, title: string) => ({ id, scope: "canvas:test", title, createdAt: "2026-12-09T09:00:00.000Z", updatedAt: "2026-12-09T10:00:00.000Z" });
const detail = (id: string, title: string) => () =>
  json({
    conversation: conv(id, title),
    messages: [0, 1].map((i) => ({ id: `m_${id.slice(2, 10)}${i}`, conversationId: id, role: i ? "assistant" : "user", text: `${title} ${i ? "answer" : "question"}`, events: [], context: null, createdAt: `2026-12-09T10:0${i}:00.000Z` })),
  });
const routes = () =>
  mockFetch({
    "GET /api/items": () => json({ items: [image], pageInfo: { nextCursor: null, total: 1 } }),
    // A placement reads the item first (canvas audit B02).
    [`GET /api/items/${image.id}`]: () => json({ item: FIXTURES.image }),
    "GET /api/agent/conversations": () => json({ conversations: [conv(A, "Hero pass"), conv(B, "Palette notes")] }),
    [`GET /api/agent/conversations/${A}`]: detail(A, "Hero pass"),
    [`GET /api/agent/conversations/${B}`]: detail(B, "Palette notes"),
  });

beforeAll(installGeometry);
afterAll(removeGeometry);
beforeEach(() => {
  __resetAgentStores();
  localStorage.clear();
});
afterEach(() => {
  appPlayer.close();
  cleanup();
  vi.unstubAllGlobals();
  setWindow(1024, 768);
});

describe("R3: the shortcut stays out of other modals", () => {
  it("the real flow player's Close button focused: no sidebar, and Escape still closes the player", async () => {
    routes();
    const doc = createCanvasDoc();
    const make = `m_${"c".repeat(32)}`;
    const ids = ["Welcome", "Done"].map((name, i) => {
      const id = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: i * 473, y: 0, name, background: "#ffffff" }, LOCAL);
      if (i === 0) setFrameMake(doc, id, make, LOCAL);
      else joinMake(doc, id, make, i, LOCAL);
      return id;
    });
    renderHost(1440, doc);
    act(() => appPlayer.open({ canvasId: "test", makeId: make, startFrameId: ids[0]! }));
    const close = await screen.findByTestId("app-player-close");
    close.focus();
    shortcut(close);
    expect(sidebar()).toBeNull();
    fireEvent.keyDown(close, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("app-player")).toBeNull());
  });

  it("an estimate confirm focused: no sidebar", () => {
    routes();
    renderHost(1440, createCanvasDoc());
    render(<EstimateConfirm estimate={estimateOf()} title="Generate" onRun={() => {}} onCancel={() => {}} />);
    const box = screen.getByTestId("estimate-confirm");
    const button = within(box).getAllByRole("button")[0]!;
    button.focus();
    shortcut(button);
    expect(sidebar()).toBeNull();
  });

  it("keyCode 229 (an IME) does nothing; the sidebar's own tab and the dock button still toggle", async () => {
    routes();
    renderHost(1440, createCanvasDoc());
    shortcut(document.body, { keyCode: 229 });
    expect(sidebar()).toBeNull();
    const button = screen.getByTestId("agent-dock-toggle");
    button.focus();
    shortcut(button);
    expect(sidebar()).not.toBeNull();
    const tab = screen.getByTestId("canvas-sidebar-tab-layers");
    tab.focus();
    shortcut(tab);
    await waitFor(() => expect(sidebar()).toBeNull());
  });
});

describe("R5: a sheet made by a resize takes focus and keeps host keys off the canvas", () => {
  it("card selected and the host focused at 1440, resize to 390: focus is in the sheet, Delete changes nothing, Escape closes", async () => {
    routes();
    store({ open: true, tab: "layers", pinned: true });
    const doc = createCanvasDoc();
    const fid = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    addText(doc, { frameId: fid, x: 40, y: 40, width: 300, height: 80, text: "Card" }, LOCAL);
    const { resize } = renderHost(1440, doc);
    const host = screen.getByTestId("canvas-host");
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${fid}`), { button: 0, clientX: 700, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(host, { pointerId: 1 });
    host.focus();
    expect(document.activeElement).toBe(host);
    await resize(390);
    // The selected tab takes focus, not the sheet root (the shared trap focuses the root first).
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("canvas-sidebar-tab-layers")));
    fireEvent.keyDown(document.activeElement!, { key: "Delete" });
    fireEvent.keyDown(host, { key: "Delete" });
    fireEvent.keyDown(host, { key: "Backspace" });
    const { left, top } = getFrame(doc, fid)!;
    fireEvent.keyDown(host, { key: "ArrowRight" });
    fireEvent.keyDown(host, { key: "ArrowDown", shiftKey: true });
    expect(getFrame(doc, fid)).toMatchObject({ left, top });
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(sidebar()).toBeNull());
    expect(getFrame(doc, fid)).toBeTruthy();
  });

  it("control: at 1440 with the sidebar a column, the same arrow moves and the same Delete removes the selected board", async () => {
    routes();
    store({ open: true, tab: "layers", pinned: true });
    const doc = createCanvasDoc();
    const fid = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    renderHost(1440, doc);
    const host = screen.getByTestId("canvas-host");
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${fid}`), { button: 0, clientX: 700, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(host, { pointerId: 1 });
    host.focus();
    expect(sidebar()!.dataset.fit).toBe("column");
    const { left } = getFrame(doc, fid)!;
    fireEvent.keyDown(host, { key: "ArrowRight" });
    expect(getFrame(doc, fid)!.left).toBeGreaterThan(left);
    fireEvent.keyDown(host, { key: "Delete" });
    await waitFor(() => expect(getFrame(doc, fid)).toBeFalsy());
  });
});

describe("the sheet closes on an action that needs the canvas", () => {
  it("390: an asset add places the card and closes the sheet", async () => {
    routes();
    store({ open: true, tab: "assets", pinned: false });
    const doc = createCanvasDoc();
    renderHost(390, doc);
    fireEvent.click(await screen.findByTestId(`canvas-tray-add-${image.id}`));
    await waitFor(() => expect(ops.listItemNodes(doc)).toHaveLength(1));
    await waitFor(() => expect(sidebar()).toBeNull());
  });

  // Canvas audit B02 review WARN: the sheet stays until the placement is written or refused.
  it("390: an asset add keeps the sheet open while the item is read, and closes it once the card is placed", async () => {
    let answer!: () => void;
    mockFetch({
      "GET /api/items": () => json({ items: [image], pageInfo: { nextCursor: null, total: 1 } }),
      [`GET /api/items/${image.id}`]: () => new Promise<Response>((done) => (answer = () => done(json({ item: FIXTURES.image })))),
    });
    store({ open: true, tab: "assets", pinned: false });
    const doc = createCanvasDoc();
    renderHost(390, doc);
    fireEvent.click(await screen.findByTestId(`canvas-tray-add-${image.id}`));
    await new Promise((done) => setTimeout(done, 20));
    expect(ops.listItemNodes(doc)).toHaveLength(0);
    expect(sidebar()).not.toBeNull();
    answer();
    await waitFor(() => expect(ops.listItemNodes(doc)).toHaveLength(1));
    await waitFor(() => expect(sidebar()).toBeNull());
  });

  it("390: an asset add of a gone item keeps the sheet open and says why", async () => {
    mockFetch({ "GET /api/items": () => json({ items: [image], pageInfo: { nextCursor: null, total: 1 } }) });
    store({ open: true, tab: "assets", pinned: false });
    const doc = createCanvasDoc();
    renderHost(390, doc);
    fireEvent.click(await screen.findByTestId(`canvas-tray-add-${image.id}`));
    const notice = await screen.findByTestId("canvas-error");
    expect(notice.textContent).toContain("is no longer in the library");
    expect(ops.listItemNodes(doc)).toHaveLength(0);
    expect(sidebar()).not.toBeNull();
    // The sheet is z-[45] and full width: the notice stack must sit above it, or the refusal is unseen.
    expect(notice.parentElement!.className).toContain("z-[46]");
  });

  it("390: an Assets drag closes the sheet once it starts, and the drop lands on the canvas; a press alone keeps it", async () => {
    routes();
    store({ open: true, tab: "assets", pinned: false });
    const doc = createCanvasDoc();
    renderHost(390, doc);
    const tile = await screen.findByTestId(`canvas-tray-item-${image.id}`);
    fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 3, pointerType: "mouse" });
    fireEvent.pointerUp(window, { clientX: 61, clientY: 60, pointerId: 3 });
    expect(sidebar()).not.toBeNull();
    fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 7, pointerType: "mouse" });
    fireEvent.pointerMove(window, { clientX: 120, clientY: 200, pointerId: 7 });
    await waitFor(() => expect(sidebar()).toBeNull());
    fireEvent.pointerMove(window, { clientX: 200, clientY: 400, pointerId: 7 });
    fireEvent.pointerUp(window, { clientX: 200, clientY: 400, pointerId: 7 });
    await waitFor(() => expect(ops.listItemNodes(doc)).toHaveLength(1));
  });

  it("800 beside a pinned dock (a wide sheet): an asset add closes it", async () => {
    routes();
    store({ open: true, tab: "assets", pinned: true });
    const doc = createCanvasDoc();
    const { resize } = renderHost(1440, doc);
    await pinDock();
    await resize(800);
    // A wide sheet still shows its close control, and Escape still closes it (reopened for the add).
    expect(within(sidebar()!).getByTestId("canvas-sidebar-close")).toBeTruthy();
    fireEvent.keyDown(sidebar()!, { key: "Escape" });
    await waitFor(() => expect(sidebar()).toBeNull());
    fireEvent.click(screen.getByTestId("canvas-sidebar-toggle"));
    await waitFor(() => expect(sidebar()!.dataset.fit).toBe("sheet"));
    fireEvent.click(await screen.findByTestId(`canvas-tray-add-${image.id}`));
    await waitFor(() => expect(ops.listItemNodes(doc)).toHaveLength(1));
    await waitFor(() => expect(sidebar()).toBeNull());
  });

  it("800 beside a pinned dock: a chat pick closes the sheet and the dock shows the thread", async () => {
    routes();
    store({ open: true, tab: "chats", pinned: true });
    const { resize } = renderHost(1440, createCanvasDoc());
    await pinDock();
    await resize(800);
    const row = await waitFor(() => sidebar()!.querySelector<HTMLElement>(`[data-testid="agent-conversation-row"][data-conversation-id="${B}"]`)!);
    fireEvent.click(within(row).getByTestId("agent-conversation"));
    await waitFor(() => expect(getSession({ type: "canvas", canvasId: "test" }).conversationId).toBe(B));
    await waitFor(() => expect(sidebar()).toBeNull());
    expect(dock().style.visibility).not.toBe("hidden");
  });

  it("800 beside a pinned dock: New chat closes the sheet", async () => {
    routes();
    store({ open: true, tab: "chats", pinned: true });
    const { resize } = renderHost(1440, createCanvasDoc());
    await pinDock();
    await resize(800);
    fireEvent.click(await screen.findByTestId("canvas-sidebar-new-chat"));
    await waitFor(() => expect(sidebar()).toBeNull());
    expect(getSession({ type: "canvas", canvasId: "test" }).thread).toBe("new");
  });
});
