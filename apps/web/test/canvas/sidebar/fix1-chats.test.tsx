/**
 * W2-4a fix batch 1 (B1, W2, W3): the sidebar's Chats tab acts through the dock's own thread actions, with the real
 * chat session store and every route a fetch mock (no real chat turn). B1: open, New chat, delete and a failed open
 * from the sidebar land in the dock like its own History actions. W2: on a phone the sheets do not stack and the hidden
 * dock does not hold Tab. W3: one list read per scope, shared by the sidebar and the dock.
 */
import { createCanvasDoc, createFrame, LOCAL } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { __resetAgentStores, getSession } from "@/agent-ui/store";
import { CanvasHost } from "@/canvas/CanvasHost";
import { json, mockFetch } from "../../agent/ui/helpers";

const SCOPE = { type: "canvas" as const, canvasId: "test" };
const A = `c_${"a".repeat(32)}`;
const B = `c_${"b".repeat(32)}`;
const conv = (id: string, title: string, updatedAt: string) => ({ id, scope: "canvas:test", title, createdAt: "2026-12-09T09:00:00.000Z", updatedAt });
const CONV_A = conv(A, "Hero pass", "2026-12-10T10:00:00.000Z");
const CONV_B = conv(B, "Palette notes", "2026-12-09T10:00:00.000Z");
const messages = (id: string, title: string) =>
  [0, 1].map((i) => ({
    id: `m_${id.slice(2, 10)}${i}`,
    conversationId: id,
    role: i % 2 ? ("assistant" as const) : ("user" as const),
    text: i % 2 ? `${title} answer ${i}` : `${title} question ${i}`,
    events: [],
    context: null,
    createdAt: `2026-12-09T10:0${i}:00.000Z`,
  }));
const detail = (c: typeof CONV_A) => () => json({ conversation: c, messages: messages(c.id, c.title) });
const LIST = "/api/agent/conversations?scope=canvas%3Atest";

function setWindow(width: number, height = 800) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
}

function renderHost(width = 1440, doc = createCanvasDoc()) {
  setWindow(width);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (w: number): ReactNode => (
    <QueryClientProvider client={client}>
      <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: null }}>
        <CanvasHost canvasId="test" doc={doc} viewportSize={{ width: w, height: 800 }} initialViewport={{ x: w / 2, y: 400, zoom: 1 }} />
      </AgentCapabilityProvider>
    </QueryClientProvider>
  );
  const utils = render(tree(width));
  const resize = (w: number) => {
    setWindow(w);
    utils.rerender(tree(w));
    act(() => void window.dispatchEvent(new Event("resize")));
  };
  return { ...utils, doc, resize };
}

const sidebar = () => screen.getByTestId("canvas-sidebar");
const dock = () => document.querySelector<HTMLElement>("aside[data-dock-view]")!;
const dockView = () => dock().getAttribute("data-dock-view");
const sideRow = (id: string) => sidebar().querySelector<HTMLElement>(`[data-testid="agent-conversation-row"][data-conversation-id="${id}"]`)!;
const listGets = (calls: { method: string; url: string }[]) => calls.filter((c) => c.method === "GET" && c.url === LIST).length;

async function openChatsTab() {
  if (!screen.queryByTestId("canvas-sidebar")) fireEvent.click(screen.getByTestId("canvas-sidebar-toggle"));
  fireEvent.click(await screen.findByTestId("canvas-sidebar-tab-chats"));
  await waitFor(() => expect(sideRow(A)).toBeTruthy());
}

/** Open the dock (restores A), pin it, and show its History. */
async function pinnedDockOnHistory() {
  fireEvent.click(screen.getByTestId("agent-dock-toggle"));
  await within(dock()).findByText("Hero pass answer 1");
  fireEvent.click(within(dock()).getByTestId("agent-pin"));
  await waitFor(() => expect(dock().hasAttribute("data-pinned")).toBe(true));
  fireEvent.click(within(dock()).getByTestId("agent-history"));
  await within(dock()).findByTestId("agent-conversations");
}

beforeEach(() => {
  __resetAgentStores();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setWindow(1024, 768);
});

describe("B1: the sidebar's Chats act through the dock's own thread actions", () => {
  it("a pick from the sidebar leaves a pinned dock's History and shows that thread's messages", async () => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: detail(CONV_B),
    });
    renderHost();
    await pinnedDockOnHistory();
    await openChatsTab();
    fireEvent.click(within(sideRow(B)).getByTestId("agent-conversation"));
    expect(await within(dock()).findByText("Palette notes answer 1")).toBeTruthy();
    expect(within(dock()).queryByTestId("agent-conversations")).toBeNull();
    expect(within(dock()).queryByText("Hero pass answer 1")).toBeNull();
    expect(getSession(SCOPE).conversationId).toBe(B);
  });

  it("New chat from the sidebar leaves History for a blank thread and focuses the composer", async () => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
    });
    renderHost();
    await pinnedDockOnHistory();
    await openChatsTab();
    fireEvent.click(screen.getByTestId("canvas-sidebar-new-chat"));
    // History is gone: the blank thread shows its start (which lists recent chats itself) and History reads closed.
    await waitFor(() => expect(within(dock()).getByTestId("agent-history").getAttribute("aria-label")).toBe("Chat history"));
    expect(within(dock()).getByTestId("agent-empty")).toBeTruthy();
    expect(getSession(SCOPE).conversationId).toBeNull();
    expect(getSession(SCOPE).thread).toBe("new");
    await waitFor(() => expect(document.activeElement).toBe(within(dock()).getByTestId("agent-composer")));
  });

  it("deleting the open thread from the sidebar leaves History and puts focus in the composer", async () => {
    let list = [CONV_A, CONV_B];
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: list }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`DELETE /api/agent/conversations/${A}`]: () => {
        list = [CONV_B];
        return json({ ok: true });
      },
    });
    renderHost();
    await pinnedDockOnHistory();
    await openChatsTab();
    fireEvent.click(within(sideRow(A)).getByTestId("agent-conversation-delete"));
    fireEvent.click(await within(sideRow(A)).findByTestId("agent-conversation-delete-confirm"));
    await waitFor(() => expect(getSession(SCOPE).conversationId).toBeNull());
    // History is gone: the blank thread shows its start (which lists recent chats itself) and History reads closed.
    await waitFor(() => expect(within(dock()).getByTestId("agent-history").getAttribute("aria-label")).toBe("Chat history"));
    expect(within(dock()).getByTestId("agent-empty")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(within(dock()).getByTestId("agent-composer")));
  });

  it("a failed open from the sidebar keeps the shown thread and says why in the dock", async () => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: () => json({ error: "boom" }, 500),
    });
    renderHost();
    await pinnedDockOnHistory();
    await openChatsTab();
    fireEvent.click(within(sideRow(B)).getByTestId("agent-conversation"));
    expect((await within(dock()).findByTestId("agent-send-notice")).textContent).toContain("could not be opened");
    expect(within(dock()).queryByTestId("agent-conversations")).toBeNull();
    expect(within(dock()).getByText("Hero pass answer 1")).toBeTruthy();
    expect(getSession(SCOPE).conversationId).toBe(A);
  });
});

describe("W2: phone sheets do not stack", () => {
  it("Inspector open, then sidebar Chats, then a pick: the Inspector closes and the dock shows the thread", async () => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: detail(CONV_B),
    });
    const doc = createCanvasDoc();
    const fid = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    renderHost(390, doc);
    const host = screen.getByTestId("canvas-host");
    // Select the frame and open its Inspector sheet.
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${fid}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(host, { pointerId: 1 });
    fireEvent.click(screen.getByTestId("maker-inspector-open"));
    await waitFor(() => expect(host.hasAttribute("data-sheet-open")).toBe(true));
    fireEvent.click(screen.getByTestId("canvas-rail-chats"));
    await waitFor(() => expect(sideRow(B)).toBeTruthy());
    fireEvent.click(within(sideRow(B)).getByTestId("agent-conversation"));
    expect(await within(dock()).findByText("Palette notes answer 1")).toBeTruthy();
    await waitFor(() => expect(host.hasAttribute("data-sheet-open")).toBe(false));
    expect(screen.queryByTestId("canvas-sidebar")).toBeNull();
    expect(dock().style.visibility).not.toBe("hidden");
  });

  it("at 390 the sidebar and the Inspector sheet never stack: the one opened last shows", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    const doc = createCanvasDoc();
    const fid = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    renderHost(390, doc);
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${fid}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    fireEvent.click(screen.getByTestId("maker-inspector-open"));
    expect(screen.getByTestId("maker-inspector")).toBeTruthy();
    fireEvent.click(screen.getByTestId("canvas-rail-layers"));
    await screen.findByTestId("canvas-sidebar");
    await waitFor(() => expect(screen.queryByTestId("maker-inspector")).toBeNull());
    fireEvent.click(screen.getByTestId("maker-inspector-open"));
    await waitFor(() => expect(screen.queryByTestId("canvas-sidebar")).toBeNull());
    expect(screen.getByTestId("maker-inspector")).toBeTruthy();
  });

  it("both pinned at 1440, then 390: Tab stays in the sidebar sheet, Escape closes it and focus comes back", async () => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
    });
    const { resize } = renderHost();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await within(dock()).findByText("Hero pass answer 1");
    fireEvent.click(within(dock()).getByTestId("agent-pin"));
    const toggle = screen.getByTestId("canvas-sidebar-toggle");
    toggle.focus();
    fireEvent.click(toggle);
    fireEvent.click(await screen.findByTestId("canvas-sidebar-pin"));
    resize(390);
    await waitFor(() => expect(screen.getByTestId("canvas-host").hasAttribute("data-sheet-open")).toBe(true));
    // The dock is a sheet now, hidden under the sidebar's sheet.
    await waitFor(() => expect(dock().style.visibility).toBe("hidden"));
    // The last control in the sheet: Tab goes round to the first one in the sheet, never into the hidden dock.
    const inSheet = [...sidebar().querySelectorAll<HTMLElement>("button:not([disabled])")];
    inSheet.at(-1)!.focus();
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(sidebar().contains(document.activeElement)).toBe(true);
    // Focus outside the sheet (on the page): Tab brings it back into the sheet.
    document.body.focus();
    fireEvent.keyDown(document.body, { key: "Tab" });
    expect(sidebar().contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("canvas-sidebar")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("canvas-sidebar-toggle")));
  });
});

describe("W3: one list read per scope", () => {
  it("a list read in flight is shared by the sidebar and the dock, and a loaded list is reused on the dock's first open", async () => {
    const held: { resolve: () => void }[] = [];
    const f = mockFetch({
      "GET /api/agent/conversations": () => new Promise<Response>((r) => held.push({ resolve: () => r(json({ conversations: [CONV_A, CONV_B] })) })),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
    });
    renderHost();
    fireEvent.click(screen.getByTestId("canvas-sidebar-toggle"));
    fireEvent.click(await screen.findByTestId("canvas-sidebar-tab-chats"));
    // Away and back while the read is pending: no second read.
    fireEvent.click(screen.getByTestId("canvas-sidebar-tab-layers"));
    fireEvent.click(screen.getByTestId("canvas-sidebar-tab-chats"));
    await waitFor(() => expect(listGets(f.calls)).toBe(1));
    // The dock opens while that read is still pending: it waits for the same read.
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await act(async () => {
      held.splice(0).forEach((h) => h.resolve());
    });
    expect(await within(dock()).findByText("Hero pass answer 1")).toBeTruthy();
    await waitFor(() => expect(sideRow(A)).toBeTruthy());
    // Let any queued read start before counting.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
      held.splice(0).forEach((h) => h.resolve());
    });
    expect(listGets(f.calls)).toBe(1);
  });

  it("out of order: a later list answer does not clear the note of a failed open", async () => {
    const held: { resolve: () => void }[] = [];
    let slow = false;
    mockFetch({
      "GET /api/agent/conversations": () =>
        slow ? new Promise<Response>((r) => held.push({ resolve: () => r(json({ conversations: [CONV_A, CONV_B] })) })) : json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: () => json({ error: "boom" }, 500),
    });
    renderHost();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await within(dock()).findByText("Hero pass answer 1");
    await openChatsTab();
    fireEvent.click(within(sideRow(B)).getByTestId("agent-conversation"));
    await waitFor(() => expect(getSession(SCOPE).threadsNote).toContain("could not be opened"));
    // An explicit refresh (the dock's History button) answers after the failed open: the note stays.
    slow = true;
    fireEvent.click(within(dock()).getByTestId("agent-history"));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
      held.splice(0).forEach((h) => h.resolve());
    });
    await waitFor(() => expect(getSession(SCOPE).op).toBeNull());
    expect(getSession(SCOPE).threadsNote).toContain("could not be opened");
  });
});
