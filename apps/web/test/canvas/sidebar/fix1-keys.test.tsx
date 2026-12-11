/**
 * W2-4a fix batch 1. W5: Cmd/Ctrl+\ toggles the sidebar from a real dock button (whose key handler stops the event in
 * bubble), but not from the chat composer, the canvas text editor, a key another handler already took, or an IME
 * composition. N1: two instances (two tabs) store only the field each changed, merged into what storage holds now.
 */
import { addText, createCanvasDoc, createFrame, LOCAL } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { __resetAgentStores } from "@/agent-ui/store";
import { CanvasHost } from "@/canvas/CanvasHost";
import { SIDEBAR_KEY } from "@/canvas/sidebar/state";
import { useCanvasSidebar } from "@/canvas/sidebar/useCanvasSidebar";
import { json, mockFetch } from "../../agent/ui/helpers";

const mac = () => /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const shortcut = (el: Element | Window, extra: Partial<KeyboardEventInit> = {}) =>
  fireEvent.keyDown(el, { key: "\\", code: "Backslash", ...(mac() ? { metaKey: true } : { ctrlKey: true }), ...extra });
const isOpen = () => !!screen.queryByTestId("canvas-sidebar");

function renderHost(size = { width: 1440, height: 800 }) {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
  const text = addText(doc, { frameId: frame, x: 100, y: 100, width: 400, height: 80, text: "Hello" }, LOCAL);
  addText(doc, { frameId: frame, x: 100, y: 300, width: 400, height: 80, text: "World" }, LOCAL);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: null }}>
        <CanvasHost canvasId="test" doc={doc} viewportSize={size} initialViewport={{ x: size.width / 2, y: size.height / 2, zoom: 0.3 }} />
      </AgentCapabilityProvider>
    </QueryClientProvider>,
  );
  return { text };
}

beforeEach(() => {
  localStorage.clear();
  __resetAgentStores();
  mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("W5: the shortcut from real controls", () => {
  it("a dock button (its key handler stops the event): toggles", async () => {
    renderHost();
    const button = screen.getByTestId("agent-dock-toggle");
    button.focus();
    shortcut(button);
    expect(isOpen()).toBe(true);
    shortcut(button);
    await waitFor(() => expect(isOpen()).toBe(false));
  });

  it("the chat composer: does not toggle", async () => {
    renderHost();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    const composer = await screen.findByTestId("agent-composer");
    composer.focus();
    shortcut(composer);
    expect(isOpen()).toBe(false);
  });

  it("the canvas text editor: does not toggle", () => {
    const { text } = renderHost();
    fireEvent.doubleClick(screen.getByTestId(`maker-node-${text}`));
    const editor = screen.getByTestId(`maker-text-editor-${text}`);
    shortcut(editor);
    expect(isOpen()).toBe(false);
  });

  it("a key already handled, or mid-composition: does not toggle", () => {
    renderHost();
    const taken = new KeyboardEvent("keydown", { key: "\\", code: "Backslash", bubbles: true, cancelable: true, ...(mac() ? { metaKey: true } : { ctrlKey: true }) });
    taken.preventDefault();
    act(() => void document.body.dispatchEvent(taken));
    expect(isOpen()).toBe(false);
    shortcut(document.body, { isComposing: true });
    expect(isOpen()).toBe(false);
    shortcut(document.body);
    expect(isOpen()).toBe(true);
  });
});

describe("W2 follow-up: the phone sheet wraps Tab at its own tabbable ends", () => {
  // Layer rows rove (one has tabIndex 0, the rest -1), so the shared trap's last match is a row Tab never lands on, and
  // Tab from the tabbable row used to leave the sheet for the toolbar hidden behind it (browser pass, 390).
  it("Tab from the last tabbable control goes to the first; Shift+Tab from the first goes to the last", () => {
    localStorage.setItem(SIDEBAR_KEY, JSON.stringify({ open: true, tab: "layers", pinned: false }));
    renderHost({ width: 390, height: 844 });
    const sheet = screen.getByTestId("canvas-sidebar");
    const tabbable = [...sheet.querySelectorAll<HTMLElement>("button, [tabindex]")].filter((el) => el.tabIndex >= 0);
    const first = tabbable[0]!;
    const last = tabbable[tabbable.length - 1]!;
    expect(last.dataset.testid).toMatch(/^canvas-layer-row-/);
    expect(sheet.querySelectorAll('[data-testid^="canvas-layer-row-"][tabindex="-1"]').length).toBeGreaterThan(0);
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });
});

describe("N1: two tabs keep each other's stored fields", () => {
  it("A pins, then B changes its tab: storage holds A's pin and B's tab", () => {
    localStorage.setItem(SIDEBAR_KEY, JSON.stringify({ open: true, tab: "layers", pinned: false }));
    const a = renderHook(() => useCanvasSidebar({ initialAssets: false, narrow: false }));
    const b = renderHook(() => useCanvasSidebar({ initialAssets: false, narrow: false }));
    act(() => a.result.current.setPinned(true));
    expect(JSON.parse(localStorage.getItem(SIDEBAR_KEY)!)).toEqual({ open: true, tab: "layers", pinned: true });
    // B still shows unpinned (no live sync): it stores only its tab.
    expect(b.result.current.pinned).toBe(false);
    act(() => b.result.current.setTab("chats"));
    expect(JSON.parse(localStorage.getItem(SIDEBAR_KEY)!)).toEqual({ open: true, tab: "chats", pinned: true });
    // A closes: only `open` changes.
    act(() => a.result.current.hide(false));
    expect(JSON.parse(localStorage.getItem(SIDEBAR_KEY)!)).toEqual({ open: false, tab: "chats", pinned: true });
  });

  it("stores after the commit, not while React computes the state", () => {
    const set = vi.spyOn(Storage.prototype, "setItem");
    const a = renderHook(() => useCanvasSidebar({ initialAssets: false, narrow: false }));
    set.mockClear();
    act(() => {
      a.result.current.show("chats");
      // Same tick, before the commit: nothing stored yet.
      expect(set).not.toHaveBeenCalled();
    });
    expect(set).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(SIDEBAR_KEY)!)).toEqual({ open: true, tab: "chats", pinned: false });
    set.mockRestore();
  });
});
