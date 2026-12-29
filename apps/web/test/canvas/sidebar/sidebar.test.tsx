import { addText, createCanvasDoc, createFrame, createSection, getFrame, joinMake, LOCAL, ops, setFrameMake, setParent } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasAgentLayerProps } from "@/agent-ui/CanvasAgentLayer";
import { EstimateConfirm } from "@/agent-ui/EstimateConfirm";
import { __resetAgentStores, getSession } from "@/agent-ui/store";
import { SIDEBAR_KEY } from "@/canvas/sidebar/state";
import { useCanvasSidebar } from "@/canvas/sidebar/useCanvasSidebar";
import { appPlayer } from "@/maker/app/player-store";
import { estimateOf, json, mockFetch } from "../../agent/ui/helpers";
import { moreTool } from "../more-tool";
import { B, boardScene, click, defaultRoutes, dock, IMAGE, installGeometry, intersects, layerBox, mac, pinDock, removeGeometry, renderHost, resetCase, selectByTestId, setWindow, shortcut, sidebar, storeSidebar } from "./harness";

const seams: { current: CanvasAgentLayerProps | null } = { current: null };
vi.mock("@/agent-ui/CanvasAgentLayer", async (orig) => {
  const real = await orig<typeof import("@/agent-ui/CanvasAgentLayer")>();
  return { ...real, CanvasAgentLayer: (p: CanvasAgentLayerProps) => { seams.current = p; return real.CanvasAgentLayer(p); } };
});

beforeAll(installGeometry);
afterAll(removeGeometry);
beforeEach(() => { __resetAgentStores(); localStorage.clear(); seams.current = null; defaultRoutes(); });
afterEach(() => { appPlayer.close(); cleanup(); vi.unstubAllGlobals(); setWindow(1024, 768); delete window.stash; });

describe("canvas sidebar core", () => {
  it("a press in the chat dock closes it only after the release, so the dock does not move before the click; other presses close it at once", async () => {
    const at = (data: Record<string, string>) => { const box = document.createElement("div"), b = document.createElement("button"); Object.assign(box.dataset, data); box.append(b); document.body.append(box); return b; };
    // the closed dock has no test id
    const inDock = at({ dockView: "capsule" }), onCanvas = at({ testid: "canvas-host" });
    try {
      const { result } = renderHook(() => useCanvasSidebar({ initialAssets: false, narrow: false }));
      act(() => result.current.show("chats"));
      let openAtClick: boolean | null = null;
      inDock.addEventListener("click", () => { openAtClick = result.current.open; });
      fireEvent.pointerDown(inDock);
      expect(result.current.open).toBe(true);
      fireEvent.pointerUp(inDock); fireEvent.click(inDock);
      expect(openAtClick).toBe(true);
      await waitFor(() => expect(result.current.open).toBe(false));
      act(() => result.current.show("chats"));
      fireEvent.pointerDown(onCanvas);
      expect(result.current.open).toBe(false);
    } finally { inDock.parentElement?.remove(); onCanvas.parentElement?.remove(); }
  });

  it("opens from toggle with 3 tabs, navigates by arrows, closes & returns focus, persists state, and merges two-tab patches", async () => {
    const first = renderHost(1200, createCanvasDoc(), { chat: false });
    expect(sidebar()).toBeNull();
    const toggle = screen.getByTestId("canvas-sidebar-toggle");
    toggle.focus(); fireEvent.click(toggle);
    const tabs = within(within(await screen.findByTestId("canvas-sidebar")).getByRole("tablist")).getAllByRole("tab");
    expect([tabs.map((t) => t.textContent), tabs[0]!.getAttribute("aria-selected")]).toEqual([["Layers", "Chats", "Assets"], "true"]);
    await waitFor(() => expect(document.activeElement).toBe(tabs[0]));
    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
    expect(screen.getByTestId("canvas-sidebar-tab-chats").getAttribute("aria-selected")).toBe("true");
    click("canvas-sidebar-close");
    expect(sidebar()).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("canvas-sidebar-toggle")));

    // Outside click closes unpinned; pinned stays and persists without taking focus on restore
    click("canvas-sidebar-toggle");
    await screen.findByTestId("canvas-sidebar");
    fireEvent.pointerDown(screen.getByTestId("canvas-host"));
    expect(sidebar()).toBeNull();
    click("canvas-sidebar-toggle"); click("canvas-sidebar-tab-chats"); click("canvas-sidebar-pin");
    fireEvent.pointerDown(screen.getByTestId("canvas-host"));
    expect([sidebar()!.dataset.pinned, JSON.parse(localStorage.getItem(SIDEBAR_KEY)!)]).toEqual(["true", { open: true, tab: "chats", pinned: true }]);
    first.unmount();
    renderHost(1200, createCanvasDoc(), { chat: false });
    const again = await screen.findByTestId("canvas-sidebar");
    expect([again.dataset.tab, again.dataset.pinned, again.contains(document.activeElement)]).toEqual(["chats", "true", false]);

    // Two tabs patch only changed fields after commit
    storeSidebar({ open: true, tab: "layers", pinned: false });
    const [a, b] = [renderHook(() => useCanvasSidebar({ initialAssets: false, narrow: false })), renderHook(() => useCanvasSidebar({ initialAssets: false, narrow: false }))];
    act(() => a.result.current.setPinned(true));
    expect(b.result.current.pinned).toBe(false);
    act(() => b.result.current.setTab("chats"));
    expect(JSON.parse(localStorage.getItem(SIDEBAR_KEY)!)).toEqual({ open: true, tab: "chats", pinned: true });
    act(() => a.result.current.hide(false));
    expect(JSON.parse(localStorage.getItem(SIDEBAR_KEY)!)).toEqual({ open: false, tab: "chats", pinned: true });
    const set = vi.spyOn(Storage.prototype, "setItem");
    const c = renderHook(() => useCanvasSidebar({ initialAssets: false, narrow: false }));
    set.mockClear();
    act(() => { c.result.current.show("chats"); expect(set).not.toHaveBeenCalled(); });
    expect(set).toHaveBeenCalledTimes(1);
    set.mockRestore();
  });

  it("lists layers, selects & frames off-screen card, groups/folds/highlights, and respects manual folds", async () => {
    const doc = createCanvasDoc();
    const section = createSection(doc, { name: "Print", left: 0, top: 0 }, LOCAL);
    const f = createFrame(doc, { name: "Summer", makeType: "ad", presetId: "ad-square", x: 0, y: 0, parentId: section }, LOCAL);
    const text = addText(doc, { frameId: f, text: "Big   sale\ntoday", x: 300, y: 300, width: 180, height: 60 }, LOCAL);
    const card = ops.placeItem(doc, { itemId: "item-a", itemKind: "image", x: -4000, y: 0, cache: { title: "Blue chair", width: 400, height: 500 } }, LOCAL);
    storeSidebar({ open: true, tab: "layers", pinned: true });
    renderHost(1200, doc, { chat: false });
    const row = (id: string) => screen.getByTestId(`canvas-layer-row-${id}`);
    expect([row(text).textContent?.includes("Big sale today"), row(section).textContent?.includes("Section · 1"), row(f).textContent?.includes("Ad · 1")]).toEqual([true, true, true]);
    expect(screen.queryByTestId(`canvas-node-${card}`)).toBeNull();
    fireEvent.click(row(card));
    await waitFor(() => expect(screen.getByTestId(`canvas-node-${card}`).dataset.selected).toBe("true"));
    expect(row(card).getAttribute("aria-current")).toBe("true");
    // Return view to frame so maker-node-${text} is in viewport
    fireEvent.click(row(f));
    fireEvent.pointerOver(row(f)); expect(screen.getByTestId(`canvas-highlight-${f}`)).toBeTruthy();
    fireEvent.pointerLeave(screen.getByTestId("canvas-layers")); expect(screen.queryByTestId(`canvas-highlight-${f}`)).toBeNull();
    click("canvas-layer-loose"); expect(screen.queryByTestId(`canvas-layer-row-${card}`)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Collapse Summer" })); expect(screen.queryByTestId(`canvas-layer-row-${text}`)).toBeNull();
    fireEvent.click(row(section)); expect(screen.queryByTestId(`canvas-layer-row-${f}`)).toBeNull();

    const scroll = HTMLElement.prototype.scrollIntoView;
    const seen: HTMLElement[] = [];
    try {
      HTMLElement.prototype.scrollIntoView = function () { seen.push(this); };
      fireEvent.pointerDown(screen.getByTestId(`maker-node-${text}`), { button: 0, pointerId: 7 });
      fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 7 });
      expect([row(section).getAttribute("aria-expanded"), row(text).getAttribute("aria-current"), screen.getByTestId("canvas-layer-loose").getAttribute("aria-expanded"), seen.includes(row(text))]).toEqual(["true", "true", "false", true]);
    } finally { HTMLElement.prototype.scrollIntoView = scroll; }

    const to = createFrame(doc, { name: "Winter", makeType: "ad", presetId: "ad-square", x: 0, y: 0, parentId: section }, LOCAL);
    addText(doc, { frameId: to, text: "Other", width: 150, height: 40 }, LOCAL);
    fireEvent.click(row(text));
    fireEvent.click(screen.getByRole("button", { name: "Collapse Winter" }));
    fireEvent.click(row(section));
    act(() => void setParent(doc, [text], to, "server"));
    expect(row(text).getAttribute("aria-current")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Collapse Winter" }));
    act(() => void addText(doc, { frameId: f, text: "Unrelated", width: 150, height: 40 }, "server"));
    expect(screen.queryByTestId(`canvas-layer-row-${text}`)).toBeNull();
    act(() => void setParent(doc, [to], null, "server"));
    expect(row(text).getAttribute("aria-current")).toBe("true");
  });

  it("library tool toggles Assets and tile drag places an item", async () => {
    const { doc } = renderHost(1200, createCanvasDoc(), { chat: false });
    const tool = moreTool("canvas-tool-tray");
    expect(tool.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(tool);
    const bar = await screen.findByTestId("canvas-sidebar");
    expect([bar.dataset.tab, !!within(bar).getByTestId("canvas-tray"), moreTool("canvas-tool-tray").getAttribute("aria-checked")]).toEqual(["assets", true, "true"]);
    const tile = await screen.findByTestId(`canvas-tray-item-${IMAGE.id}`);
    fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 7, pointerType: "mouse" });
    fireEvent.pointerMove(window, { clientX: 800, clientY: 500, pointerId: 7 });
    expect(screen.getByTestId("canvas-drag-ghost")).toBeTruthy();
    fireEvent.pointerUp(window, { clientX: 800, clientY: 500, pointerId: 7 });
    await waitFor(() => expect(ops.listItemNodes(doc).map((n) => n.itemId)).toEqual([IMAGE.id]));
    click("canvas-sidebar-tab-layers");
    fireEvent.click(moreTool("canvas-tool-tray")); expect(sidebar()!.dataset.tab).toBe("assets");
    fireEvent.click(moreTool("canvas-tool-tray")); expect(sidebar()).toBeNull();
  });
});

describe("shortcuts, sheet mode & Inspector clearance", () => {
  it("shortcut respects typing targets, IME, prevented keys, dock/sidebar, and other modals", async () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const text = addText(doc, { frameId: f, x: 100, y: 100, width: 400, height: 80, text: "Hello" }, LOCAL);
    const make = `m_${"c".repeat(32)}`;
    const appIds = ["Welcome", "Done"].map((name, i) => {
      const id = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: i * 473, y: 0, name, background: "#ffffff" }, LOCAL);
      if (i === 0) setFrameMake(doc, id, make, LOCAL); else joinMake(doc, id, make, i, LOCAL);
      return id;
    });
    renderHost(1440, doc, { initialViewport: { x: 720, y: 400, zoom: 0.3 } });
    const taken = new KeyboardEvent("keydown", { key: "\\", code: "Backslash", bubbles: true, cancelable: true, ...(mac() ? { metaKey: true } : { ctrlKey: true }) });
    taken.preventDefault(); act(() => void document.body.dispatchEvent(taken));
    shortcut(document.body, { isComposing: true }); shortcut(document.body, { keyCode: 229 });
    fireEvent.doubleClick(screen.getByTestId(`maker-node-${text}`));
    shortcut(screen.getByTestId(`maker-text-editor-${text}`));
    expect(sidebar()).toBeNull();

    const dockBtn = screen.getByTestId("agent-dock-toggle");
    dockBtn.focus(); shortcut(dockBtn);
    expect(sidebar()!.style.left).toBe("64px");
    const tab = screen.getByTestId("canvas-sidebar-tab-layers");
    tab.focus(); shortcut(tab);
    await waitFor(() => expect(sidebar()).toBeNull());

    fireEvent.click(dockBtn);
    const composer = await screen.findByTestId("agent-composer");
    composer.focus(); shortcut(composer);
    expect(sidebar()).toBeNull();

    act(() => appPlayer.open({ canvasId: "test", makeId: make, startFrameId: appIds[0]! }));
    const close = await screen.findByTestId("app-player-close");
    close.focus(); shortcut(close); expect(sidebar()).toBeNull();
    fireEvent.keyDown(close, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("app-player")).toBeNull());

    render(<EstimateConfirm estimate={estimateOf()} title="Generate" onRun={() => {}} onCancel={() => {}} />);
    const estBtn = within(screen.getByTestId("estimate-confirm")).getAllByRole("button")[0]!;
    estBtn.focus(); shortcut(estBtn); expect(sidebar()).toBeNull();

    (document.activeElement as HTMLElement | null)?.blur();
    shortcut(window);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("canvas-sidebar-tab-layers")));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect([sidebar(), document.activeElement]).toEqual([null, screen.getByTestId("canvas-sidebar-toggle")]));
  });

  it("390 sheet wraps Tab across roving rows, closes on pick/drag/add, keeps open while pending or failed", async () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    addText(doc, { frameId: f, x: 100, y: 100, width: 400, height: 80, text: "Hello" }, LOCAL);
    addText(doc, { frameId: f, x: 100, y: 300, width: 400, height: 80, text: "World" }, LOCAL);
    storeSidebar({ open: true, tab: "layers", pinned: false });
    renderHost(390, doc);
    const sheet = sidebar()!;
    expect([sheet.className.includes("!w-full"), sheet.style.left, screen.queryByTestId("canvas-sidebar-pin"), screen.getByTestId("canvas-host").hasAttribute("data-sheet-open")]).toEqual([true, "", null, true]);
    const tabbable = [...sheet.querySelectorAll<HTMLElement>("button, [tabindex]")].filter((el) => el.tabIndex >= 0);
    const [first, last] = [tabbable[0]!, tabbable.at(-1)!];
    expect([last.getAttribute("aria-label"), last.closest("li")!.dataset.hoverId]).toEqual(["Collapse Board", f]);
    last.focus(); fireEvent.keyDown(last, { key: "Tab" }); expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true }); expect(document.activeElement).toBe(last);
    const card = act(() => ops.placeItem(doc, { itemId: "item-a", itemKind: "image", x: 0, y: 0, cache: { title: "Blue chair", width: 400, height: 500 } }, LOCAL)) as unknown as string;
    const cardId = ops.listItemNodes(doc)[0]!.id;
    void card;
    click(`canvas-layer-row-${cardId}`);
    await waitFor(() => expect(sidebar()).toBeNull());
    expect([screen.getByTestId(`canvas-node-${cardId}`).dataset.selected, screen.getByTestId("canvas-host").hasAttribute("data-sheet-open")]).toEqual(["true", false]);
    resetCase();

    // Pending add waits; tap on tile keeps sheet; drag closes once started; missing item shows error above sheet
    let answer!: () => void;
    mockFetch({ "GET /api/items": () => json({ items: [IMAGE], pageInfo: { nextCursor: null, total: 1 } }), [`GET /api/items/${IMAGE.id}`]: () => new Promise<Response>((done) => (answer = () => done(json({ item: FIXTURES.image })))) });
    storeSidebar({ open: true, tab: "assets", pinned: false });
    const d2 = createCanvasDoc();
    renderHost(390, d2);
    const tile = await screen.findByTestId(`canvas-tray-item-${IMAGE.id}`);
    fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 3, pointerType: "mouse" });
    fireEvent.pointerUp(window, { clientX: 61, clientY: 60, pointerId: 3 });
    expect(sidebar()).not.toBeNull();
    fireEvent.click(await screen.findByTestId(`canvas-tray-add-${IMAGE.id}`));
    await new Promise((r) => setTimeout(r, 20));
    expect([ops.listItemNodes(d2).length, !!sidebar()]).toEqual([0, true]);
    answer();
    await waitFor(() => expect([ops.listItemNodes(d2).length, sidebar()]).toEqual([1, null]));
    resetCase();

    defaultRoutes(); storeSidebar({ open: true, tab: "assets", pinned: false });
    const d3 = createCanvasDoc();
    renderHost(390, d3);
    const t3 = await screen.findByTestId(`canvas-tray-item-${IMAGE.id}`);
    fireEvent.pointerDown(t3, { button: 0, clientX: 60, clientY: 60, pointerId: 7, pointerType: "mouse" });
    fireEvent.pointerMove(window, { clientX: 120, clientY: 200, pointerId: 7 });
    await waitFor(() => expect(sidebar()).toBeNull());
    fireEvent.pointerMove(window, { clientX: 200, clientY: 400, pointerId: 7 });
    fireEvent.pointerUp(window, { clientX: 200, clientY: 400, pointerId: 7 });
    await waitFor(() => expect(ops.listItemNodes(d3)).toHaveLength(1));
    resetCase();

    mockFetch({ "GET /api/items": () => json({ items: [IMAGE], pageInfo: { nextCursor: null, total: 1 } }) });
    storeSidebar({ open: true, tab: "assets", pinned: false });
    renderHost(390, createCanvasDoc());
    fireEvent.click(await screen.findByTestId(`canvas-tray-add-${IMAGE.id}`));
    const notice = await screen.findByTestId("canvas-error");
    expect([notice.textContent?.includes("is no longer in the library"), notice.parentElement!.className.includes("z-[46]"), !!sidebar()]).toEqual([true, true, true]);
  });

  it("resize to sheet blocks host keys; wide sheet closes on add/chat; focusNodes clears Inspector", async () => {
    storeSidebar({ open: true, tab: "layers", pinned: true });
    const doc = createCanvasDoc();
    const fid = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    addText(doc, { frameId: fid, x: 40, y: 40, width: 300, height: 80, text: "Card" }, LOCAL);
    const { resize } = renderHost(1440, doc);
    const host = screen.getByTestId("canvas-host");
    selectByTestId(`maker-frame-${fid}`, 700, 400); host.focus();
    const { left, top } = getFrame(doc, fid)!;
    fireEvent.keyDown(host, { key: "ArrowRight" }); expect(getFrame(doc, fid)!.left).toBeGreaterThan(left);
    const moved = getFrame(doc, fid)!;
    await resize(390);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("canvas-sidebar-tab-layers")));
    for (const k of ["Delete", "Backspace", "ArrowRight", "ArrowDown"]) fireEvent.keyDown(host, { key: k });
    expect(getFrame(doc, fid)).toMatchObject({ left: moved.left, top });
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(sidebar()).toBeNull());
    resetCase();

    // Wide sheet at 800 beside pinned dock closes on Escape, asset add, chat pick, New chat
    storeSidebar({ open: true, tab: "assets", pinned: true });
    const d2 = createCanvasDoc();
    const h2 = renderHost(1440, d2);
    await pinDock(); await h2.resize(800);
    fireEvent.keyDown(sidebar()!, { key: "Escape" }); await waitFor(() => expect(sidebar()).toBeNull());
    click("canvas-sidebar-toggle"); await waitFor(() => expect(sidebar()!.dataset.fit).toBe("sheet"));
    fireEvent.click(await screen.findByTestId(`canvas-tray-add-${IMAGE.id}`));
    await waitFor(() => expect([ops.listItemNodes(d2).length, sidebar()]).toEqual([1, null]));
    click("canvas-sidebar-toggle"); fireEvent.click(await screen.findByTestId("canvas-sidebar-tab-chats"));
    const row = await waitFor(() => sidebar()!.querySelector<HTMLElement>(`[data-testid="agent-conversation-row"][data-conversation-id="${B}"]`)!);
    fireEvent.click(within(row).getByTestId("agent-conversation"));
    await waitFor(() => expect([getSession({ type: "canvas", canvasId: "test" }).conversationId, sidebar(), dock().style.visibility !== "hidden"]).toEqual([B, null, true]));
    click("canvas-sidebar-toggle"); fireEvent.click(await screen.findByTestId("canvas-sidebar-new-chat"));
    await waitFor(() => expect([sidebar(), getSession({ type: "canvas", canvasId: "test" }).thread]).toEqual([null, "new"]));
    resetCase();

    // Inspector clearance at 1440 & 390
    storeSidebar({ open: true, tab: "layers", pinned: true });
    const s1 = boardScene();
    renderHost(1440, s1.doc, { height: 900, chat: false, initialViewport: { x: 0, y: 0, zoom: 0.1 } });
    click(`canvas-layer-row-${s1.text}`);
    const insp = screen.getByTestId("maker-inspector");
    const r = parseFloat(insp.style.right);
    const b1 = layerBox(s1.doc, s1.frame, s1.text);
    expect([b1.left >= 360, b1.right <= 1440, intersects(b1, { left: 1440 - r - parseFloat(insp.style.width), right: 1440 - r, top: 0, bottom: 900 })]).toEqual([true, true, false]);
    resetCase();

    const s2 = boardScene(900);
    renderHost(390, s2.doc, { height: 844, chat: true, initialViewport: { x: 0, y: 0, zoom: 0.1 } });
    selectByTestId(`maker-frame-${s2.frame}`); click("maker-inspector-open");
    act(() => seams.current!.focusNodes!([s2.text]));
    expect(intersects(layerBox(s2.doc, s2.frame, s2.text), { left: 8, right: 382, top: 844 - 8 - 844 * 0.46, bottom: 836 })).toBe(false);
  });
});
