/** Interact and devices drawn by the site overlay (S2b): the bar controls, the device views and the exit rules. */
import { createCanvasDoc } from "@stash/doc";
import type { FrameNode, SiteState } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { __resetAgentStores } from "@/agent-ui/store";
import { __resetFrameViews, getDevicesFrame, useFrameBarWidth } from "@/maker/site/frame-view";
import { __resetInteract, enterInteract, getActivePreview, isInteracting } from "@/maker/site/interact";
import { Overlay } from "@/maker/site/overlay";
import { getSiteSelection, setSiteSelection } from "@/maker/site/selection-store";
import { __resetFrameStarts } from "@/maker/site/start";
import { siteKey } from "@/maker/site/useSite";
import * as toast from "@/library/Toast";
import * as Y from "yjs";

const MAKE = `m_${"a".repeat(32)}`;
const MAKE2 = `m_${"b".repeat(32)}`;
const frame = (id: string, extra: Partial<FrameNode> = {}): FrameNode =>
  ({ id, type: "frame", name: `Site ${id}`, orderIndex: "a0", left: 720, top: 450, width: 1440, height: 900, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, parentId: null, makeType: "site", presetId: "site-desktop", background: "#ffffff", makeId: MAKE, ...extra }) as FrameNode;
const pages = [
  { path: "index", title: "Home", file: "index.html" },
  { path: "about", title: "About", file: "about.html" },
];
const built = (makeId: string, frameId: string, rev = 2): SiteState => ({ makeId, title: "Drop", canvasId: "c1", frameId, rev, pages, versions: [], spec: null, lastExport: null }) as unknown as SiteState;
type View = { left: number; top: number; right: number; bottom: number } | undefined;

function show(frames: FrameNode[], selected: string[], seeds: SiteState[]) {
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false, staleTime: Infinity } } });
  for (const s of seeds) qc.setQueryData(siteKey(s.makeId), s);
  const doc = createCanvasDoc();
  // The document holds the same frames as the props (the canvas draws from it); Interact undo reads it live.
  for (const f of frames) {
    const m = new Y.Map<unknown>();
    for (const [k, v] of Object.entries(f)) if (v !== undefined) m.set(k, v);
    doc.getMap<Y.Map<unknown>>("artboards").set(f.id, m);
  }
  const select = vi.fn();
  const ui = (sel: string[], view?: View, zoom = 0.5) => (
    <QueryClientProvider client={qc}>
      <div data-testid="canvas-host" tabIndex={-1} />
      {frames.map((f) => (
        <div key={f.id} data-testid={`maker-frame-${f.id}`} role="group" tabIndex={-1} />
      ))}
      <Overlay canvasId="c1" doc={doc} frames={frames} childrenOf={new Map()} selected={new Set(sel)} zoom={zoom} view={view} select={select} />
    </QueryClientProvider>
  );
  const view = render(ui(selected));
  return { qc, doc, select, rerender: (sel: string[], v?: View, zoom?: number) => view.rerender(ui(sel, v, zoom)) };
}

afterEach(() => {
  cleanup();
  __resetAgentStores();
  __resetFrameStarts();
  __resetInteract();
  __resetFrameViews();
  setSiteSelection(null);
  vi.unstubAllGlobals();
});

describe("site overlay, interact and devices", () => {
  it("a compact bar above the frame's right end reserves its width on the label row; above the left end it hides the label", () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(120);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(36);
    // zoom 0.2: the 1440 frame is 288 px on screen, so the bar is compact (120 x 36 px = 600 x 180 world units).
    const { rerender } = show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    rerender(["f1"], undefined, 0.2);
    const width = renderHook(() => useFrameBarWidth("f1"));
    expect(screen.getByTestId("site-bar-f1").dataset.side).toBe("above");
    expect(width.result.current).toBe(120);
    cleanup();
    __resetFrameViews();
    // A frame over the right end pushes the control to the left end, over the label: the label hides.
    const blocker = frame("f2", { left: 1300, top: -150, width: 200, height: 100, makeId: MAKE2 });
    const second = show([frame("f1"), blocker], ["f1"], [built(MAKE, "f1")]);
    second.rerender(["f1"], undefined, 0.2);
    const hidden = renderHook(() => useFrameBarWidth("f1"));
    expect(screen.getByTestId("site-bar-f1").dataset.side).toBe("above-start");
    expect(hidden.result.current).toBe(Number.MAX_SAFE_INTEGER);
    vi.restoreAllMocks();
  });

  it("shows Interact, Devices and the page menu for a built frame, and Exit while interacting", () => {
    show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    expect(getActivePreview()).toMatchObject({ frameId: "f1", device: "desktop", page: "index", rev: 2 });
    expect(screen.queryByTestId("site-bar-interact-f1")).toBeNull();
    fireEvent.click(screen.getByTestId("site-bar-exit-f1"));
    expect(isInteracting()).toBe(false);
    expect(screen.getByTestId("site-bar-page-f1")).toBeTruthy();
    expect(screen.getByTestId("site-bar-devices-f1").getAttribute("aria-pressed")).toBe("false");
  });

  it("turns devices on for one frame at a time, drawn passive beside the frame", () => {
    const { rerender } = show([frame("f1"), frame("f2", { left: 6000, makeId: MAKE2 })], ["f1"], [built(MAKE, "f1"), built(MAKE2, "f2")]);
    fireEvent.click(screen.getByTestId("site-bar-devices-f1"));
    const phone = screen.getByTestId("site-device-preview-phone-f1");
    expect(phone.getAttribute("tabindex")).toBe("-1");
    expect(phone.hasAttribute("inert")).toBe(true);
    expect(phone.getAttribute("sandbox")).toBe("allow-scripts");
    expect(screen.getByTestId("site-device-view-tablet-f1").style.width).toBe("820px");
    expect(screen.getByTestId("site-device-view-phone-f1").style.width).toBe("390px");

    rerender(["f2"]);
    fireEvent.click(screen.getByTestId("site-bar-devices-f2"));
    expect(getDevicesFrame()).toBe("f2");
    expect(screen.queryByTestId("site-device-view-phone-f1")).toBeNull();
    expect(screen.getByTestId("site-device-view-phone-f2")).toBeTruthy();
  });

  it("a device label enters Interact on that view; the view takes the pointer and the tab stop", () => {
    show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    fireEvent.click(screen.getByTestId("site-bar-devices-f1"));
    const winFocus = vi.fn();
    const win = vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue({ focus: winFocus } as unknown as Window);
    fireEvent.click(screen.getByTestId("site-device-label-phone-f1"));
    expect(winFocus).toHaveBeenCalled(); // keys follow the frame window, not only the element
    win.mockRestore();
    expect(getActivePreview()).toMatchObject({ frameId: "f1", device: "phone" });
    const phone = screen.getByTestId("site-device-preview-phone-f1");
    expect(phone.getAttribute("data-interact")).toBe("true");
    expect(phone.getAttribute("tabindex")).toBe("0");
    expect(phone.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(phone);
    expect(screen.getByTestId("site-device-preview-tablet-f1").hasAttribute("inert")).toBe(true);
  });

  it("switching page in the page menu ends Interact and drops this frame's canvas selection", () => {
    show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    setSiteSelection({ makeId: MAKE, rev: 2, page: "index", stashId: "s3", tag: "h1", text: "Hi" }, { surface: "canvas", canvasId: "c1", frameId: "f1" });
    fireEvent.change(screen.getByTestId("site-bar-page-f1"), { target: { value: "about" } });
    expect(isInteracting()).toBe(false);
    expect(getSiteSelection()).toBeNull();
  });

  it("a change of canvas selection, any navigation, or culling ends Interact; culling puts focus on the host", () => {
    const { rerender } = show([frame("f1"), frame("f2", { left: 6000, makeId: MAKE2 })], ["f1"], [built(MAKE, "f1"), built(MAKE2, "f2")]);
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    rerender(["f2"]);
    expect(isInteracting()).toBe(false);

    rerender(["f1"]);
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    rerender(["f1"], undefined, 0.6); // zoom
    expect(isInteracting()).toBe(false);

    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    rerender(["f1"], { left: 0, top: 0, right: 3000, bottom: 2000 }, 0.6); // pan
    expect(isInteracting()).toBe(false);
  });

  it("a new rev of the make ends Interact", async () => {
    const { qc } = show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    act(() => void qc.setQueryData(siteKey(MAKE), built(MAKE, "f1", 3)));
    await waitFor(() => expect(isInteracting()).toBe(false));
  });

  it("a make that answers a definitive refusal ends Interact: the gate follows what the renderer draws", async () => {
    const { qc } = show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    expect(isInteracting()).toBe(true);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } })));
    await act(async () => void (await qc.refetchQueries({ queryKey: siteKey(MAKE) }).catch(() => undefined)));
    // The query keeps its old data after the error; the renderer draws no build for a gone make, so neither may the gate.
    expect(qc.getQueryData(siteKey(MAKE))).toBeTruthy();
    await waitFor(() => expect(isInteracting()).toBe(false));
  });

  it("a culled active view exits with focus on the canvas host", () => {
    const { rerender } = show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    const far = { left: 10000, top: 10000, right: 12000, bottom: 11000 };
    rerender(["f1"], far, 0.5);
    act(() => void enterInteract({ canvasId: "c1", frameId: "f1", makeId: MAKE, page: "index", rev: 2, device: "desktop" }));
    rerender(["f1"], far, 0.5);
    expect(isInteracting()).toBe(false);
    expect(document.activeElement).toBe(screen.getByTestId("canvas-host"));
  });

  it("unmounting the overlay ends Interact on its canvas", () => {
    show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    cleanup();
    expect(isInteracting()).toBe(false);
  });

  it("a press outside the active view ends it with focus on the frame; a press in a text field keeps its focus", () => {
    show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    fireEvent.click(screen.getByTestId("site-bar-devices-f1"));
    fireEvent.click(screen.getByTestId("site-device-label-phone-f1"));
    fireEvent.pointerDown(screen.getByTestId("site-device-preview-phone-f1")); // a touch not routed into the frame lands on the active iframe
    expect(isInteracting()).toBe(true);
    fireEvent.pointerDown(screen.getByTestId("canvas-host"));
    expect(isInteracting()).toBe(false);
    expect(document.activeElement).toBe(screen.getByTestId("maker-frame-f1"));

    const field = document.createElement("textarea");
    document.body.append(field);
    field.focus();
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    field.focus();
    fireEvent.pointerDown(field);
    expect(isInteracting()).toBe(false);
    expect(document.activeElement).toBe(field);
    field.remove();
  });

  it("a press on a bar button that is not Interact or Exit ends Interact; Exit and the device labels decide for themselves", () => {
    show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    fireEvent.pointerDown(screen.getByTestId("site-bar-exit-f1"));
    expect(isInteracting()).toBe(true);
    fireEvent.pointerDown(screen.getByTestId("site-bar-devices-f1"));
    expect(isInteracting()).toBe(false);
  });

  it("focus moving into another frame document (the site panel's preview) ends Interact and stays there", async () => {
    show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    const panel = document.createElement("iframe");
    panel.tabIndex = 0;
    document.body.append(panel);
    // Chrome fires focus and focusin on the iframe element in this page (jsdom does not, so it is sent here).
    act(() => (panel.focus(), void panel.dispatchEvent(new FocusEvent("focusin", { bubbles: true }))));
    await waitFor(() => expect(isInteracting()).toBe(false));
    expect(document.activeElement).toBe(panel);
    panel.remove();
    // A pick in the panel moves focus to the panel's edit field: the same.
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    const field = document.createElement("textarea");
    document.body.append(field);
    act(() => field.focus());
    await waitFor(() => expect(isInteracting()).toBe(false));
    expect(document.activeElement).toBe(field);
    field.remove();
  });

  it("a pick in the site panel ends Interact even when focus stays in the active view", () => {
    show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    fireEvent.click(screen.getByTestId("site-bar-devices-f1"));
    fireEvent.click(screen.getByTestId("site-device-label-phone-f1"));
    expect(document.activeElement).toBe(screen.getByTestId("site-device-preview-phone-f1"));
    // Chrome can keep focus in the active view when the press lands in the panel's preview: only the pick arrives.
    act(() => setSiteSelection({ makeId: MAKE, rev: 2, page: "index", stashId: "s0001", tag: "a", text: "Home" }, { surface: "panel", canvasId: null, frameId: null }));
    expect(isInteracting()).toBe(false);
    expect(document.activeElement).toBe(screen.getByTestId("maker-frame-f1"));
  });

  it("a selection change while focus is in the active view puts focus on the frame, not on the page body", () => {
    const { rerender } = show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    fireEvent.click(screen.getByTestId("site-bar-devices-f1"));
    fireEvent.click(screen.getByTestId("site-device-label-phone-f1"));
    expect(document.activeElement).toBe(screen.getByTestId("site-device-preview-phone-f1"));
    rerender([]);
    expect(isInteracting()).toBe(false);
    expect(document.activeElement).toBe(screen.getByTestId("maker-frame-f1"));
  });

  it("Exit on the compact bar puts focus on its Site button (Interact sits in the closed menu)", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(120);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(36);
    const { rerender } = show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    rerender(["f1"], undefined, 0.2);
    fireEvent.click(screen.getByTestId("site-bar-more-f1"));
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    expect(isInteracting()).toBe(true);
    fireEvent.click(screen.getByTestId("site-bar-exit-f1"));
    expect(isInteracting()).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("site-bar-more-f1")));
    vi.restoreAllMocks();
  });

  it("Enter on the selected frame enters Interact", () => {
    show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    fireEvent.keyDown(screen.getByTestId("maker-frame-f1"), { key: "Enter" });
    expect(getActivePreview()).toMatchObject({ frameId: "f1", device: "desktop" });
  });
});

describe("site overlay, messages from the active view", () => {
  it("a pick in the active view becomes the canvas selection; a modifier wheel forwarded by it exits to the frame", () => {
    show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    fireEvent.click(screen.getByTestId("site-bar-devices-f1"));
    const passive = screen.getByTestId("site-device-preview-tablet-f1") as HTMLIFrameElement;
    fireEvent.click(screen.getByTestId("site-device-label-phone-f1"));
    const phone = screen.getByTestId("site-device-preview-phone-f1") as HTMLIFrameElement;
    const pick = { type: "stash-site-select", stashId: "s3", rect: { x: 0, y: 0, width: 1, height: 1 }, text: "Hello", tag: "h1", editable: true, href: null, alt: null };
    act(() => void window.dispatchEvent(new MessageEvent("message", { source: passive.contentWindow, data: pick })));
    expect(getSiteSelection()).toBeNull();
    act(() => void window.dispatchEvent(new MessageEvent("message", { source: phone.contentWindow, data: pick })));
    expect(getSiteSelection()).toMatchObject({ makeId: MAKE, page: "index", rev: 2, stashId: "s3" });
    act(() => void window.dispatchEvent(new MessageEvent("message", { source: phone.contentWindow, data: { type: "stash-site-key", key: "zoom-exit" } })));
    expect(isInteracting()).toBe(false);
    expect(document.activeElement).toBe(screen.getByTestId("maker-frame-f1"));
    // After exit the same window counts for nothing.
    setSiteSelection(null);
    act(() => void window.dispatchEvent(new MessageEvent("message", { source: phone.contentWindow, data: pick })));
    expect(getSiteSelection()).toBeNull();
  });
});

describe("site overlay, undo and a new Interact", () => {
  const withHistory = (): SiteState =>
    ({ ...built(MAKE, "f1"), versions: [{ rev: 2, kind: "edit", fromRev: null }, { rev: 1, kind: "build", fromRev: null }] }) as unknown as SiteState;
  const undoFrom = (el: HTMLIFrameElement) =>
    act(() => void window.dispatchEvent(new MessageEvent("message", { source: el.contentWindow, data: { type: "stash-site-key", key: "undo" } })));
  const posts = () => (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST");

  it("undo from the active view steps an unlocked site back one version", async () => {
    show([frame("f1")], ["f1"], [withHistory()]);
    fireEvent.click(screen.getByTestId("site-bar-devices-f1"));
    fireEvent.click(screen.getByTestId("site-device-label-phone-f1"));
    undoFrom(screen.getByTestId("site-device-preview-phone-f1") as HTMLIFrameElement);
    await waitFor(() => expect(posts()).toHaveLength(1));
    const [url, init] = posts()[0]!;
    expect(String(url)).toContain(`/${MAKE}/site/versions`);
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ rev: 2, restoreRev: 1 });
  });

  it("undo from the active view of a locked frame changes nothing", async () => {
    show([frame("f1", { locked: true })], ["f1"], [withHistory()]);
    fireEvent.click(screen.getByTestId("site-bar-devices-f1"));
    fireEvent.click(screen.getByTestId("site-device-label-phone-f1"));
    const el = screen.getByTestId("site-device-preview-phone-f1") as HTMLIFrameElement;
    expect(getActivePreview()).toMatchObject({ frameId: "f1", device: "phone" });
    undoFrom(el);
    await new Promise((r) => setTimeout(r, 20));
    expect(posts()).toHaveLength(0);
  });

  it("undo refuses with a message when the frame is locked after entering Interact (fix batch W4)", async () => {
    const spy = vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    const { doc } = show([frame("f1")], ["f1"], [withHistory()]);
    fireEvent.click(screen.getByTestId("site-bar-devices-f1"));
    fireEvent.click(screen.getByTestId("site-device-label-phone-f1"));
    const el = screen.getByTestId("site-device-preview-phone-f1") as HTMLIFrameElement;
    expect(getActivePreview()).toMatchObject({ frameId: "f1", device: "phone" });
    // A peer locks the frame; this page's props have not caught up yet.
    doc.getMap<Y.Map<unknown>>("artboards").get("f1")!.set("locked", true);
    undoFrom(el);
    await new Promise((r) => setTimeout(r, 20));
    expect(posts()).toHaveLength(0);
    expect(spy).toHaveBeenCalledWith({ message: expect.stringMatching(/locked/i) });
    spy.mockRestore();
  });

  it("when the active view loads its page, focus goes out and back so keys reach the new document", () => {
    show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    fireEvent.click(screen.getByTestId("site-bar-devices-f1"));
    fireEvent.click(screen.getByTestId("site-device-label-phone-f1"));
    const phone = screen.getByTestId("site-device-preview-phone-f1") as HTMLIFrameElement;
    expect(document.activeElement).toBe(phone);
    // jsdom sends no focus events for an iframe, so the calls are recorded.
    const order: string[] = [];
    const blur = phone.blur.bind(phone);
    const focus = phone.focus.bind(phone);
    phone.blur = () => (order.push("blur"), blur());
    phone.focus = (o?: FocusOptions) => (order.push("focus"), focus(o));
    fireEvent.load(phone);
    expect(order).toEqual(["blur", "focus"]);
    expect(document.activeElement).toBe(phone);
    expect(isInteracting()).toBe(true);
  });

  it("a page load does not take focus back from a field the person moved to", () => {
    show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    fireEvent.click(screen.getByTestId("site-bar-devices-f1"));
    fireEvent.click(screen.getByTestId("site-device-label-phone-f1"));
    const phone = screen.getByTestId("site-device-preview-phone-f1") as HTMLIFrameElement;
    const field = document.body.appendChild(document.createElement("textarea"));
    field.focus(); // the exit check for this focus move is deferred; the load comes first
    fireEvent.load(phone);
    expect(document.activeElement).toBe(field);
    field.remove();
  });

  it("each Interact draws a new iframe: a window from the last one counts for nothing", () => {
    show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    fireEvent.click(screen.getByTestId("site-bar-devices-f1"));
    fireEvent.click(screen.getByTestId("site-device-label-phone-f1"));
    const first = screen.getByTestId("site-device-preview-phone-f1") as HTMLIFrameElement;
    fireEvent.click(screen.getByTestId("site-bar-exit-f1"));
    fireEvent.click(screen.getByTestId("site-device-label-phone-f1"));
    const second = screen.getByTestId("site-device-preview-phone-f1") as HTMLIFrameElement;
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    expect(first.isConnected).toBe(false);
    const pick = { type: "stash-site-select", stashId: "s3", rect: { x: 0, y: 0, width: 1, height: 1 }, text: "Hello", tag: "h1", editable: true, href: null, alt: null };
    act(() => void window.dispatchEvent(new MessageEvent("message", { source: first.contentWindow, data: pick })));
    expect(getSiteSelection()).toBeNull();
    act(() => void window.dispatchEvent(new MessageEvent("message", { source: second.contentWindow, data: pick })));
    expect(getSiteSelection()).toMatchObject({ stashId: "s3" });
  });
});

describe("site overlay in Google mode", () => {
  it("mounts no bar, no Interact, no device views and no message listener", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false, staleTime: Infinity } } });
    qc.setQueryData(siteKey(MAKE), built(MAKE, "f1"));
    const add = vi.spyOn(window, "addEventListener");
    render(
      <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: "operator" }}>
        <QueryClientProvider client={qc}>
          <Overlay canvasId="c1" doc={createCanvasDoc()} frames={[frame("f1")]} childrenOf={new Map()} selected={new Set(["f1"])} zoom={0.5} view={undefined} select={vi.fn()} />
        </QueryClientProvider>
      </AgentCapabilityProvider>,
    );
    expect(screen.queryByTestId("site-bar-f1")).toBeNull();
    expect(screen.queryByTestId("site-bar-interact-f1")).toBeNull();
    expect(screen.queryByTestId("site-device-view-phone-f1")).toBeNull();
    expect(add.mock.calls.some(([type]) => type === "message")).toBe(false);
    add.mockRestore();
  });
});
