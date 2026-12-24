import { createCanvasDoc } from "@stash/doc";
import type { FrameNode, SiteState } from "@stash/schema";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { __resetAgentStores } from "@/agent-ui/store";
import * as toast from "@/library/Toast";
import { __resetFrameViews, getDevicesFrame, useFrameBarWidth } from "@/maker/site/frame-view";
import { enterInteract, getActivePreview, isInteracting } from "@/maker/site/interact";
import { Overlay } from "@/maker/site/overlay";
import { getSiteSelection, setSiteSelection } from "@/maker/site/selection-store";
import { siteKey } from "@/maker/site/useSite";
import { jsonRes, makeQc, resetSiteUi, siteFrame, siteStateOf, TWO_PAGES } from "./ui-helpers";

const MAKE = `m_${"a".repeat(32)}`;
const MAKE2 = `m_${"b".repeat(32)}`;
const frame = (id: string, extra: Partial<FrameNode> = {}) => siteFrame(id, { makeId: MAKE, ...extra });
const built = (makeId: string, frameId: string, rev = 2): SiteState => siteStateOf(makeId, frameId, { title: "Drop", rev, pages: TWO_PAGES, versions: [] });
type View = { left: number; top: number; right: number; bottom: number } | undefined;

function show(frames: FrameNode[], selected: string[], seeds: SiteState[]) {
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  const qc = makeQc();
  for (const s of seeds) qc.setQueryData(siteKey(s.makeId), s);
  const doc = createCanvasDoc();
  for (const f of frames) {
    const m = new Y.Map<unknown>();
    for (const [k, v] of Object.entries(f)) if (v !== undefined) m.set(k, v);
    doc.getMap<Y.Map<unknown>>("artboards").set(f.id, m);
  }
  const select = vi.fn();
  const ui = (sel: string[], view?: View, zoom = 0.5) => (
    <QueryClientProvider client={qc}>
      <div data-testid="canvas-host" tabIndex={-1} />
      {frames.map((f) => <div key={f.id} data-testid={`maker-frame-${f.id}`} role="group" tabIndex={-1} />)}
      <Overlay canvasId="c1" doc={doc} frames={frames} childrenOf={new Map()} selected={new Set(sel)} zoom={zoom} view={view} select={select} />
    </QueryClientProvider>
  );
  const view = render(ui(selected));
  return { qc, doc, select, rerender: (sel: string[], v?: View, zoom?: number) => view.rerender(ui(sel, v, zoom)) };
}

const openMenu = (id = "f1") => {
  const more = screen.getByTestId(`site-bar-more-${id}`);
  if (more.getAttribute("aria-expanded") === "false") fireEvent.click(more);
};
const openPhone = () => {
  openMenu();
  fireEvent.click(screen.getByTestId("site-bar-devices-f1"));
  fireEvent.click(screen.getByTestId("site-device-label-phone-f1"));
  return screen.getByTestId("site-device-preview-phone-f1") as HTMLIFrameElement;
};
const sendMsg = (el: HTMLIFrameElement, data: unknown) => act(() => void window.dispatchEvent(new MessageEvent("message", { source: el.contentWindow, data })));
const PICK = { type: "stash-site-select", stashId: "s3", rect: { x: 0, y: 0, width: 1, height: 1 }, text: "Hello", tag: "h1", editable: true, href: null, alt: null };

afterEach(() => { __resetAgentStores(); resetSiteUi(); });

describe("site overlay, interact and devices", () => {
  it("reserves compact bar width on label row or hides label when pushed left, and returns Exit focus to Site button", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(120);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(36);
    const { rerender } = show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    rerender(["f1"], undefined, 0.2);
    expect(screen.getByTestId("site-bar-f1").dataset.side).toBe("above");
    expect(renderHook(() => useFrameBarWidth("f1")).result.current).toBe(120);

    fireEvent.click(screen.getByTestId("site-bar-more-f1"));
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    fireEvent.click(screen.getByTestId("site-bar-exit-f1"));
    expect(isInteracting()).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("site-bar-more-f1")));

    cleanup();
    __resetFrameViews();
    const second = show([frame("f1"), frame("f2", { left: 1300, top: -150, width: 200, height: 100, makeId: MAKE2 })], ["f1"], [built(MAKE, "f1")]);
    second.rerender(["f1"], undefined, 0.2);
    expect(screen.getByTestId("site-bar-f1").dataset.side).toBe("above-start");
    expect(renderHook(() => useFrameBarWidth("f1")).result.current).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("toggles Interact via bar or Enter, switches devices one frame at a time, and focuses active device iframe", () => {
    const { rerender } = show([frame("f1"), frame("f2", { left: 6000, makeId: MAKE2 })], ["f1"], [built(MAKE, "f1"), built(MAKE2, "f2")]);
    fireEvent.keyDown(screen.getByTestId("maker-frame-f1"), { key: "Enter" });
    expect(getActivePreview()).toMatchObject({ frameId: "f1", device: "desktop", page: "index", rev: 2 });
    expect(screen.queryByTestId("site-bar-interact-f1")).toBeNull();
    fireEvent.click(screen.getByTestId("site-bar-exit-f1"));
    expect(isInteracting()).toBe(false);

    openMenu();
    fireEvent.click(screen.getByTestId("site-bar-devices-f1"));
    const phone = screen.getByTestId("site-device-preview-phone-f1");
    expect([phone.getAttribute("tabindex"), phone.hasAttribute("inert"), phone.getAttribute("sandbox")]).toEqual(["-1", true, "allow-scripts"]);
    expect(screen.getByTestId("site-device-view-tablet-f1").style.width).toBe("820px");
    expect(screen.getByTestId("site-device-view-phone-f1").style.width).toBe("390px");

    const winFocus = vi.fn();
    const win = vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue({ focus: winFocus } as unknown as Window);
    fireEvent.click(screen.getByTestId("site-device-label-phone-f1"));
    expect(winFocus).toHaveBeenCalled();
    win.mockRestore();
    expect(getActivePreview()).toMatchObject({ frameId: "f1", device: "phone" });
    const activePhone = screen.getByTestId("site-device-preview-phone-f1");
    expect([activePhone.getAttribute("data-interact"), activePhone.getAttribute("tabindex"), activePhone.hasAttribute("inert")]).toEqual(["true", "0", false]);
    expect(document.activeElement).toBe(activePhone);
    expect(screen.getByTestId("site-device-preview-tablet-f1").hasAttribute("inert")).toBe(true);

    rerender(["f2"]);
    openMenu("f2");
    fireEvent.click(screen.getByTestId("site-bar-devices-f2"));
    expect(getDevicesFrame()).toBe("f2");
    expect(screen.queryByTestId("site-device-view-phone-f1")).toBeNull();
  });

  it("exits Interact on page switch, selection/zoom/pan/rev/404/cull/unmount", async () => {
    const { qc, rerender } = show([frame("f1"), frame("f2", { left: 6000, makeId: MAKE2 })], ["f1"], [built(MAKE, "f1"), built(MAKE2, "f2")]);
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    setSiteSelection({ makeId: MAKE, rev: 2, page: "index", stashId: "s3", tag: "h1", text: "Hi" }, { surface: "canvas", canvasId: "c1", frameId: "f1" });
    openMenu();
    fireEvent.change(screen.getByTestId("site-bar-page-f1"), { target: { value: "about" } });
    expect(isInteracting()).toBe(false);
    expect(getSiteSelection()).toBeNull();

    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    rerender(["f2"]);
    expect(isInteracting()).toBe(false);

    rerender(["f1"]);
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    rerender(["f1"], undefined, 0.6);
    expect(isInteracting()).toBe(false);

    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    rerender(["f1"], { left: 0, top: 0, right: 3000, bottom: 2000 }, 0.6);
    expect(isInteracting()).toBe(false);

    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    act(() => void qc.setQueryData(siteKey(MAKE), built(MAKE, "f1", 3)));
    await waitFor(() => expect(isInteracting()).toBe(false));

    const far = { left: 10000, top: 10000, right: 12000, bottom: 11000 };
    rerender(["f1"], far, 0.5);
    act(() => void enterInteract({ canvasId: "c1", frameId: "f1", makeId: MAKE, page: "index", rev: 3, device: "desktop" }));
    rerender(["f1"], far, 0.5);
    expect(isInteracting()).toBe(false);
    expect(document.activeElement).toBe(screen.getByTestId("canvas-host"));

    rerender(["f1"], undefined, 0.5);
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ error: "not found" }, 404)));
    await act(async () => void (await qc.refetchQueries({ queryKey: siteKey(MAKE) }).catch(() => undefined)));
    await waitFor(() => expect(isInteracting()).toBe(false));

    cleanup();
    show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    cleanup();
    expect(isInteracting()).toBe(false);
  });

  it("handles outside press, bar button press, focus loss, panel pick, and selection change focus", async () => {
    const { rerender } = show([frame("f1")], ["f1"], [built(MAKE, "f1")]);
    const phone = openPhone();
    fireEvent.pointerDown(phone);
    expect(isInteracting()).toBe(true);
    fireEvent.pointerDown(screen.getByTestId("canvas-host"));
    expect(isInteracting()).toBe(false);
    expect(document.activeElement).toBe(screen.getByTestId("maker-frame-f1"));

    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    fireEvent.pointerDown(screen.getByTestId("site-bar-exit-f1"));
    expect(isInteracting()).toBe(true);
    openMenu();
    fireEvent.pointerDown(screen.getByTestId("site-bar-devices-f1"));
    expect(isInteracting()).toBe(false);

    // Focus moving into panel iframe or textarea exits without stealing focus
    const panel = document.body.appendChild(Object.assign(document.createElement("iframe"), { tabIndex: 0 }));
    const field = document.body.appendChild(document.createElement("textarea"));
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    act(() => (panel.focus(), void panel.dispatchEvent(new FocusEvent("focusin", { bubbles: true }))));
    await waitFor(() => expect(isInteracting()).toBe(false));
    expect(document.activeElement).toBe(panel);
    fireEvent.click(screen.getByTestId("site-bar-interact-f1"));
    act(() => field.focus());
    fireEvent.pointerDown(field);
    await waitFor(() => expect(isInteracting()).toBe(false));
    expect(document.activeElement).toBe(field);
    panel.remove();
    field.remove();

    // Panel pick or canvas deselect exits and returns focus to frame
    fireEvent.click(screen.getByTestId("site-device-label-phone-f1"));
    act(() => setSiteSelection({ makeId: MAKE, rev: 2, page: "index", stashId: "s0001", tag: "a", text: "Home" }, { surface: "panel", canvasId: null, frameId: null }));
    expect(isInteracting()).toBe(false);
    expect(document.activeElement).toBe(screen.getByTestId("maker-frame-f1"));

    fireEvent.click(screen.getByTestId("site-device-label-phone-f1"));
    rerender([]);
    expect(isInteracting()).toBe(false);
    expect(document.activeElement).toBe(screen.getByTestId("maker-frame-f1"));
  });

  it("gates messages to active iframe, bounces focus on reload, remounts fresh iframe per Interact, and handles undo/lock", async () => {
    const withHistory = (): SiteState => ({ ...built(MAKE, "f1"), versions: [{ rev: 2, kind: "edit", fromRev: null }, { rev: 1, kind: "build", fromRev: null }] }) as unknown as SiteState;
    const { doc } = show([frame("f1")], ["f1"], [withHistory()]);
    const phone = openPhone();
    const passive = screen.getByTestId("site-device-preview-tablet-f1") as HTMLIFrameElement;

    sendMsg(passive, PICK);
    expect(getSiteSelection()).toBeNull();
    sendMsg(phone, PICK);
    expect(getSiteSelection()).toMatchObject({ makeId: MAKE, page: "index", rev: 2, stashId: "s3" });

    // Load bounces focus when iframe holds focus, and does not steal from a field
    const order: string[] = [];
    const blur = phone.blur.bind(phone);
    const focus = phone.focus.bind(phone);
    phone.blur = () => (order.push("blur"), blur());
    phone.focus = (o?: FocusOptions) => (order.push("focus"), focus(o));
    fireEvent.load(phone);
    expect(order).toEqual(["blur", "focus"]);
    const field = document.body.appendChild(document.createElement("textarea"));
    field.focus();
    fireEvent.load(phone);
    expect(document.activeElement).toBe(field);
    field.remove();

    // Undo from unlocked active view posts restore
    const posts = () => (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST");
    sendMsg(phone, { type: "stash-site-key", key: "undo" });
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(String((posts()[0]![1] as RequestInit).body))).toEqual({ rev: 2, restoreRev: 1 });

    // Peer lock after entering Interact refuses undo with toast
    const spy = vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    doc.getMap<Y.Map<unknown>>("artboards").get("f1")!.set("locked", true);
    sendMsg(phone, { type: "stash-site-key", key: "undo" });
    await new Promise((r) => setTimeout(r, 20));
    expect(posts()).toHaveLength(1);
    expect(spy).toHaveBeenCalledWith({ message: expect.stringMatching(/locked/i) });

    // zoom-exit drops iframe; re-entering mounts a new iframe
    sendMsg(phone, { type: "stash-site-key", key: "zoom-exit" });
    expect(isInteracting()).toBe(false);
    expect(document.activeElement).toBe(screen.getByTestId("maker-frame-f1"));
    setSiteSelection(null);
    sendMsg(phone, PICK);
    expect(getSiteSelection()).toBeNull();

    fireEvent.click(screen.getByTestId("site-device-label-phone-f1"));
    const second = screen.getByTestId("site-device-preview-phone-f1") as HTMLIFrameElement;
    expect(second).not.toBe(phone);
    expect(phone.isConnected).toBe(false);
    sendMsg(phone, PICK);
    expect(getSiteSelection()).toBeNull();
    sendMsg(second, PICK);
    expect(getSiteSelection()).toMatchObject({ stashId: "s3" });
  });

  it("mounts no bar, device views, or message listener in Google mode", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const qc = makeQc();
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
    expect(screen.queryByTestId("site-device-view-phone-f1")).toBeNull();
    expect(add.mock.calls.some(([type]) => type === "message")).toBe(false);
  });
});
