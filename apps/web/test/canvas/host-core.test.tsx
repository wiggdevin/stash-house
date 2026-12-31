import { addText, createCanvasDoc, createFrame, frameChildren, groupNodes, listGroups, LOCAL, ops, pinLivePanel, replaceItemNode, SERVER, setLocked } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { FILE_IN_MAX, FILE_IN_STAGGER_MS, fileIn, fileInCount, FLY_MS } from "@/agent-ui/dock/fileIn";
import { itemQueryKey } from "@/canvas/CanvasNode";
import { cullNodes, lodFor, tileSizeFor } from "@/canvas/cull";
import { marqueeHits, pinchViewport } from "@/canvas/gesture";
import { cacheFromSummary, summaryFromItem } from "@/canvas/summary";
import { bottomFadeMask, moreBelow, useMoreBelow } from "@/canvas/useEdgeFade";
import { fitInsets, fitViewport, MAX_ZOOM, screenToWorld, worldToScreen, zoomAt } from "@/canvas/viewport";
import { DEFAULT_SIZE, dragNode, pickNode, placeCard, renderHost, stubFetch, touchPtr, undoKey, worldTransform } from "./helpers";
import { moreTool } from "./more-tool";

const isSelected = (id: string) => screen.getByTestId(`canvas-node-${id}`).dataset.selected === "true";

beforeEach(() => { stubFetch(); });
afterEach(() => { cleanup(); document.body.innerHTML = ""; vi.unstubAllGlobals(); delete window.stash; });

describe("CanvasHost core, selection, focus, kits, and window.stash API", () => {
  it("focus_nodes shows a group by its id and selects what is in it", () => {
    const doc = createCanvasDoc(), a = placeCard(doc, 20_000, 20_000), b = placeCard(doc, 20_400, 20_000), alone = placeCard(doc, 0, 0);
    const g = groupNodes(doc, [a, b], "Sources", LOCAL);
    renderHost(doc);
    const ask = (command: object) => {
      const respond = vi.fn();
      act(() => { window.dispatchEvent(new CustomEvent("stash:client-command", { detail: { command, commandId: "c", respond } })); });
      return respond.mock.calls[0]![0];
    };
    pickNode(`canvas-node-${alone}`);
    // Showing it moves the view and leaves the selection alone.
    expect(ask({ type: "focus_nodes", ids: [g], select: false })).toEqual({ ok: true, result: { focused: [g], selected: [alone] } });
    expect([a, b].map((id) => !!screen.queryByTestId(`canvas-node-${id}`))).toEqual([true, true]);
    ask({ type: "set_viewport", x: 0, y: 0, zoom: 1 });
    expect(screen.queryByTestId(`canvas-node-${a}`)).toBeNull();
    const out = ask({ type: "focus_nodes", ids: [g] });
    expect(out).toMatchObject({ ok: true, result: { focused: [g] } });
    expect([...out.result.selected].sort()).toEqual([a, b].sort());
    expect([a, b].map(isSelected)).toEqual([true, true]);
    // A card and a group together, in the order asked and once each, and an id that is on neither list.
    expect(ask({ type: "focus_nodes", ids: [g, alone, "gone", g] }).result.focused).toEqual([g, alone]);
    expect(ask({ type: "focus_nodes", ids: ["gone"] })).toEqual({ ok: false, error: "No matching nodes or groups found on canvas" });
  });
  it("focus_nodes keeps a group with a frame clear of the inspector it opens", () => {
    const doc = createCanvasDoc(), f = createFrame(doc, { makeType: "board", presetId: "custom", width: 1600, height: 400, x: 20_000, y: 0 }, LOCAL);
    const g = groupNodes(doc, [f], "Screens", LOCAL), b = listGroups(doc)[0]!.bounds;
    renderHost(doc, { viewportSize: { width: 1200, height: 800 } });
    act(() => { window.dispatchEvent(new CustomEvent("stash:client-command", { detail: { command: { type: "focus_nodes", ids: [g] }, commandId: "c", respond: vi.fn() } })); });
    expect(screen.getByTestId("maker-inspector")).toBeTruthy();
    const [x, y, zoom] = [...worldTransform().matchAll(/-?[\d.]+(?=px|\))/g)].map((m) => Number(m[0])) as [number, number, number];
    const edge = { left: (b.left - b.width / 2) * zoom + x, right: (b.left + b.width / 2) * zoom + x, top: (b.top - b.height / 2) * zoom + y };
    expect(edge.left).toBeGreaterThanOrEqual(0);
    expect(edge.right).toBeLessThanOrEqual(908);
    expect(edge.top).toBeGreaterThanOrEqual(99);
    // the selection follows the order asked too, so the first one asked for is the one the inspector shows
    let other = ""; const respond = vi.fn();
    act(() => { other = createFrame(doc, { makeType: "board", presetId: "custom", width: 400, height: 400, x: 24_000, y: 0 }, LOCAL); });
    act(() => { window.dispatchEvent(new CustomEvent("stash:client-command", { detail: { command: { type: "focus_nodes", ids: [g, other, other] }, commandId: "c", respond } })); });
    expect(respond.mock.calls[0]![0].result).toEqual({ focused: [g, other], selected: [f, other] });
  });

  it("renders/culls nodes, switches LOD, clips overflow, handles Delete/focus/hotkey-boundary/SelectAll, and drags", async () => {
    const doc = createCanvasDoc();
    const near = placeCard(doc, 0, 0), far = placeCard(doc, 50_000, 50_000);
    const { host } = renderHost(doc);

    expect([host.getAttribute("aria-label"), host.dataset.status]).toEqual(["Canvas test", "local"]);
    expect(host.className.split(/\s+/)).toContain("overflow-clip");
    expect(host.className.split(/\s+/)).not.toContain("overflow-hidden");
    expect(screen.getByRole("toolbar", { name: "Canvas tools" })).toBe(screen.getByTestId("canvas-toolbar"));
    for (const b of screen.getByTestId("canvas-toolbar").querySelectorAll("button")) expect(b.getAttribute("aria-label")).toBeTruthy();
    expect(screen.getByTestId(`canvas-node-${near}`).getAttribute("aria-label")).toBe("Image: At 0,0");
    expect(screen.queryByTestId(`canvas-node-${far}`)).toBeNull();
    expect(screen.getByTestId("canvas-status").textContent).toContain("2 items");
    await waitFor(() => expect(screen.getByTestId(`canvas-node-missing-${near}`)).toBeTruthy());

    act(() => ops.moveNodes(doc, [far], -50_000, -50_000, "agent:test"));
    expect(screen.getByTestId(`canvas-node-${far}`)).toBeTruthy();

    for (const mod of ["metaKey", "ctrlKey"] as const) {
      for (const t of [host, document.body]) {
        fireEvent.keyDown(t, { key: "a", [mod]: true });
        expect([isSelected(near), isSelected(far)]).toEqual([true, true]);
        fireEvent.keyDown(host, { key: "Escape" });
      }
    }

    const node = screen.getByTestId(`canvas-node-${near}`);
    pickNode(`canvas-node-${near}`);
    expect([isSelected(near), screen.getByTestId(`canvas-node-resize-${near}`).getAttribute("aria-label")]).toEqual([true, "Resize At 0,0"]);
    fireEvent.keyDown(node, { key: "ArrowRight" });
    expect(ops.listItemNodes(doc).find((n) => n.id === near)!.left).toBe(10);

    const boundary = document.createElement("div"); boundary.setAttribute("data-hotkey-boundary", "");
    const inner = document.createElement("span"); boundary.appendChild(inner); host.appendChild(boundary);
    fireEvent.keyDown(inner, { key: "Delete" });
    fireEvent.keyDown(screen.getByTestId("canvas-tool-delete"), { key: "Backspace" });
    expect(ops.listItemNodes(doc)).toHaveLength(2);
    boundary.remove();

    node.focus(); fireEvent.keyDown(node, { key: "Delete" });
    expect([ops.listItemNodes(doc).length, document.activeElement]).toEqual([1, host]);
    undoKey(host);
    setLocked(doc, [near], true, LOCAL); fireEvent.keyDown(host, { key: "Delete" });
    expect(ops.listItemNodes(doc)).toHaveLength(2);
    setLocked(doc, [near], false, LOCAL);
    const again = screen.getByTestId(`canvas-node-${near}`);
    pickNode(`canvas-node-${near}`, 2); again.focus();
    fireEvent.click(screen.getByTestId("canvas-tool-delete"));
    expect(document.activeElement).toBe(host);
    undoKey(host); expect(ops.listItemNodes(doc)).toHaveLength(2);
    cleanup();

    const d2 = createCanvasDoc(), id = placeCard(d2, 0, 0);
    renderHost(d2, { initialViewport: { x: 500, y: 400, zoom: 0.02 } });
    expect(screen.getByTestId(`canvas-node-${id}`).dataset.lod).toBe("dot");
    cleanup();
    renderHost(d2, { initialViewport: { x: 500, y: 400, zoom: 0.5 } });
    dragNode(`canvas-node-${id}`, [100, 100], [150, 120], { pointerId: 1 });
    expect([ops.listItemNodes(d2)[0]!.left, ops.listItemNodes(d2)[0]!.top]).toEqual([100, 40]);
  });

  it("explodes kits, detaches parts, aborts stale explode on replace, and resizes kit without dragging parts", async () => {
    const kit = FIXTURES["design-kit"];
    stubFetch({ [kit.id]: kit });
    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: kit.id, itemKind: "design-kit", x: 0, y: 0, width: 200, height: 100, cache: { title: kit.title, width: 200, height: 100 } }, LOCAL);
    renderHost(doc);
    pickNode(`canvas-node-${id}`);
    fireEvent.click(moreTool("canvas-tool-explode"));
    await waitFor(() => expect(ops.listItemNodes(doc).map((n) => n.part)).toEqual([null, ...kit.canvas.parts]));

    const palette = ops.listItemNodes(doc).find((n) => n.part === "palette")!;
    const pBefore = [palette.left, palette.top];
    pickNode(`canvas-node-${id}`);
    dragNode(`canvas-node-resize-${id}`, [100, 50], [150, 80]);
    expect([ops.listItemNodes(doc).find((n) => n.id === id)!.width, ops.listItemNodes(doc).find((n) => n.id === id)!.height]).toEqual([250, 130]);
    expect([ops.listItemNodes(doc).find((n) => n.id === palette.id)!.left, ops.listItemNodes(doc).find((n) => n.id === palette.id)!.top]).toEqual(pBefore);

    pickNode(`canvas-node-${palette.id}`);
    fireEvent.click(moreTool("canvas-tool-detach"));
    await waitFor(() => expect(ops.listItemNodes(doc).find((n) => n.part === "palette")!.detachedFrom).toBe(id));
    const detached = ops.listItemNodes(doc).find((n) => n.part === "palette")!;
    expect([detached.id !== palette.id, detached.parentId, isSelected(detached.id)]).toEqual([true, null, true]);
    cleanup();

    let answer: (r: Response) => void = () => undefined;
    vi.stubGlobal("fetch", vi.fn((url: unknown) => (String(url).endsWith(`/api/items/${kit.id}`) ? new Promise<Response>((r) => (answer = r)) : Promise.resolve(new Response("{}", { status: 404 })))));
    const d2 = createCanvasDoc(), k2 = ops.placeItem(d2, { itemId: kit.id, itemKind: "design-kit", x: 0, y: 0, cache: { title: kit.title, width: 1600, height: 1200 } }, LOCAL);
    renderHost(d2);
    pickNode(`canvas-node-${k2}`); fireEvent.click(moreTool("canvas-tool-explode"));
    act(() => void replaceItemNode(d2, k2, { itemId: "syn-kit-b", itemKind: "design-kit", cache: { title: "Syn kit B", cover: null, width: 1600, height: 1200 } }, SERVER));
    await act(async () => { answer(Response.json({ item: kit })); await new Promise((r) => setTimeout(r, 30)); });
    expect(ops.listItemNodes(d2).map((n) => n.part ?? null)).toEqual([null]);
    expect(screen.getByTestId("canvas-error").textContent).toMatch(/item changed while loading/);
  });

  it("handles window.stash.canvas API (place, explode, move, setView, notes/groups, help, telemetry, server-fresh check)", async () => {
    const doc = createCanvasDoc(), origins: unknown[] = [];
    doc.on("afterTransaction", (t) => origins.push(t.origin));
    const { client, unmount } = renderHost(doc);
    const api = window.stash!.canvas!;
    expect(api.canvasId()).toBe("test");
    await expect(api.place("unknown-item")).rejects.toThrow(/not in the library/);

    client.setQueryData(itemQueryKey(FIXTURES.image.id), FIXTURES.image);
    await expect(api.place(FIXTURES.image.id)).rejects.toThrow(/not in the library/);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 503 })));
    await expect(api.place(FIXTURES.image.id)).rejects.toThrow(/503/);

    const kit = FIXTURES["design-kit"], read = vi.fn(async () => Response.json({ item: kit }));
    vi.stubGlobal("fetch", read);
    let kitNode = "";
    await act(async () => { kitNode = await api.place(kit.id, { x: 50_000, y: 0 }); });
    client.clear(); read.mockClear();
    await act(async () => { expect(await api.explode(kitNode)).toHaveLength(kit.canvas.parts.length); });
    expect(read).toHaveBeenCalledOnce();
    act(() => api.remove([kitNode]));

    const a = placeCard(doc, 0, 0), b = placeCard(doc, 40, 10);
    setLocked(doc, [b], true, LOCAL);
    act(() => {
      expect(api.move([a, b, "missing", a], 2, 4)).toEqual({ changed: [a], unchanged: [b], missing: ["missing"] });
      expect(origins.at(-1)).toBe("agent:window");
      expect(api.setView(a, { viewCrop: "1:1" }).changed).toEqual([a]);
      expect(api.setView(a, { viewCrop: "1:1" }).unchanged).toEqual([a]);
      expect(() => api.setView(a, { viewCrop: "bogus" })).toThrow(/4:5/);
      setLocked(doc, [b], false, LOCAL);
      api.setReference(a, { referenceNote: "use this layout", referenceRole: "layout" });
      const g = api.group([a, b], "Heroes");
      expect(api.groups()[0]).toMatchObject({ id: g, name: "Heroes", autoFitEnabled: true, locked: false });
      expect(api.nodes().find((n) => n.id === a)).toMatchObject({ parentId: g, referenceNote: "use this layout", referenceRole: "layout" });
      api.renameGroup(g, "Hero sections");
      expect([api.setGroup([b], null), api.ungroup(g), api.groups()]).toEqual([[b], [a], []]);
      expect(api.setReference("missing", { referenceRole: "type" })).toEqual({ changed: [], missing: ["missing"], unchanged: [] });
    });

    const help = window.stash!.help!();
    for (const m of Object.keys(api)) {
      expect(help["canvas." + m]!.signature).toContain(m + "(");
      expect(() => Reflect.apply(Reflect.get(api, m), api, [false, false, false, false])).toThrow(help["canvas." + m]!.signature);
    }
    const send = vi.fn(async () => Response.json({ id: "r1" }, { status: 201 }));
    vi.stubGlobal("fetch", send);
    const body = { kind: "bug" as const, feature: "canvas", what: "missing", idea: "show" };
    for (const patch of [{ kind: "other" }, { feature: "a".repeat(81) }, { what: " " }, { canvasId: "other" }]) {
      await expect(Promise.resolve().then(() => Reflect.apply(window.stash!.report!, undefined, [{ ...body, ...patch }]))).rejects.toThrow("report(");
    }
    expect(await window.stash!.report!(body)).toBe("r1");
    expect(send).toHaveBeenCalledWith("/api/agent/telemetry", expect.objectContaining({ method: "POST", body: JSON.stringify({ ...body, canvasId: "test" }) }));
    unmount();
    expect(window.stash?.canvas).toBeUndefined();
    expect(() => api.groups()).toThrow(/reloaded/);
  });
});

describe("gestures, tray drag, pinch, phone toolbar, wheel scroll, and audit fixes", () => {
  it("handles marquee, Space/middle pan, drag undo boundary, wheel scroll strips, and template scroll refusal", async () => {
    const doc = createCanvasDoc();
    const a = placeCard(doc, 0, 0, { width: 200, height: 200 }), b = placeCard(doc, 400, 0, { width: 200, height: 200 }), c = placeCard(doc, 0, 300, { width: 200, height: 200 });
    const { host } = renderHost(doc);

    const panel = document.createElement("div"); panel.dataset.panelScroll = ""; panel.style.overflowX = "auto";
    Object.defineProperties(panel, { clientWidth: { value: 100 }, scrollWidth: { value: 300 } });
    host.appendChild(panel);
    expect([fireEvent.wheel(panel, { deltaX: -91, deltaY: 2, cancelable: true }), fireEvent.wheel(panel, { deltaX: 91, deltaY: 2, cancelable: true })]).toEqual([false, true]);
    panel.scrollLeft = 200; expect(fireEvent.wheel(panel, { deltaX: 91, deltaY: 2, cancelable: true })).toBe(false);
    panel.remove();

    const sheet = document.createElement("div"); sheet.dataset.lod = "sheet";
    const strip = document.createElement("ol"); strip.style.overflowX = "auto";
    Object.defineProperties(strip, { clientWidth: { value: 100 }, scrollWidth: { value: 300 } });
    sheet.appendChild(strip); host.appendChild(sheet);
    const beforeW = worldTransform();
    expect([fireEvent.wheel(strip, { deltaX: 91, deltaY: 2, cancelable: true }), worldTransform()]).toEqual([true, beforeW]);
    strip.scrollLeft = 200;
    expect(fireEvent.wheel(strip, { deltaX: 91, deltaY: 2, cancelable: true })).toBe(false);
    expect(worldTransform()).not.toBe(beforeW);
    cleanup();

    const h2 = renderHost(doc).host;
    dragNode("canvas-host", [380, 280], [1000, 420], { pointerId: 1 });
    expect([isSelected(a), isSelected(b), isSelected(c)]).toEqual([true, true, false]);
    dragNode("canvas-host", [450, 650], [520, 720], { pointerId: 2, shiftKey: true });
    expect(isSelected(c)).toBe(true);
    fireEvent.pointerDown(h2, { button: 0, clientX: 50, clientY: 50, pointerId: 3 }); fireEvent.pointerUp(h2, { pointerId: 3 });
    expect([isSelected(a), isSelected(b), isSelected(c)]).toEqual([false, false, false]);

    fireEvent.keyDown(screen.getByTestId("canvas-tool-delete"), { key: " " }); expect(h2.dataset.hand).toBeUndefined();
    fireEvent.keyDown(h2, { key: " " }); expect(h2.dataset.hand).toBe("grab");
    dragNode(`canvas-node-${a}`, [500, 400], [560, 430], { pointerId: 1 });
    expect(worldTransform()).toBe("translate(560px, 430px) scale(1)");
    fireEvent.keyUp(h2, { key: " " });

    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 1, clientX: 500, clientY: 400, pointerId: 1 });
    fireEvent.pointerMove(h2, { clientX: 450, clientY: 380, pointerId: 1 }); fireEvent.pointerUp(h2, { pointerId: 1 });
    expect(worldTransform()).toBe("translate(510px, 410px) scale(1)");

    dragNode(`canvas-node-${a}`, [500, 400], [560, 400], { pointerId: 1, steps: [[510, 400], [560, 400]] });
    fireEvent.keyDown(h2, { key: "ArrowRight" });
    expect(ops.listItemNodes(doc).find((n) => n.id === a)!.left).toBe(70);
    undoKey(h2); expect(ops.listItemNodes(doc).find((n) => n.id === a)!.left).toBe(60);
    undoKey(h2); expect(ops.listItemNodes(doc).find((n) => n.id === a)!.left).toBe(0);
    cleanup();

    const tmpl = FIXTURES["site-template"];
    stubFetch({ [tmpl.id]: tmpl });
    const d3 = createCanvasDoc(), tid = ops.placeItem(d3, { itemId: tmpl.id, itemKind: "site-template", x: -250, y: 0, width: 400, height: 400, display: "sheet" }, LOCAL);
    const other = ops.placeItem(d3, { itemId: "other", itemKind: "image", x: 200, y: 0, width: 100, height: 100 }, LOCAL);
    const h3 = renderHost(d3).host, scroller = await screen.findByTestId("site-sheet-scroll");
    Object.defineProperties(scroller, { scrollHeight: { value: 500 }, clientHeight: { value: 200 } });
    dragNode(`canvas-node-${other}`, [700, 400], [750, 400], { pointerId: 1, release: false });
    scroller.scrollTop = 150; fireEvent.scroll(scroller);
    expect([screen.getByTestId("canvas-error").textContent, scroller.scrollTop]).toEqual([expect.stringMatching(/View did nothing/), 0]);
    fireEvent.pointerUp(h3, { clientX: 750, clientY: 400, pointerId: 1 });
    scroller.scrollTop = 150; fireEvent.scroll(scroller);
    expect((d3.getMap("artboards").get(tid) as Y.Map<unknown>).get("viewScroll")).toBe(0.5);
  });

  it("handles tray pointer drag, Direction offset, Escape cancel, unmount cleanup, and non-overlapping Add", async () => {
    const image = summaryFromItem(FIXTURES.image);
    stubFetch({ [image.id]: FIXTURES.image }, (url) => (url.startsWith("/api/items?") ? Response.json({ items: [image], pageInfo: { nextCursor: null, total: 1 } }) : null));
    const doc = createCanvasDoc(); placeCard(doc, 200, 0);
    const { unmount } = renderHost(doc, { trayOpen: true });
    await screen.findByTestId("canvas-tray");
    await waitFor(() => expect(screen.getByTestId("inspo-direction").style.getPropertyValue("--dir-left")).toBe("440px"));

    fireEvent.click(await screen.findByTestId(`canvas-tray-add-${image.id}`));
    await waitFor(() => expect(ops.listItemNodes(doc)).toHaveLength(2));
    const [a, b] = ops.listItemNodes(doc).map((n) => ({ l: n.left - n.width / 2, r: n.left + n.width / 2, t: n.top - n.height / 2, btm: n.top + n.height / 2 }));
    expect(a!.l < b!.r && a!.r > b!.l && a!.t < b!.btm && a!.btm > b!.t).toBe(false);

    const tile = screen.getByTestId(`canvas-tray-item-${image.id}`);
    fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 3 }); fireEvent.pointerUp(window, { clientX: 61, clientY: 60, pointerId: 3 });
    expect(ops.listItemNodes(doc)).toHaveLength(2);

    fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 7, pointerType: "mouse" });
    fireEvent.pointerMove(window, { clientX: 300, clientY: 200, pointerId: 7 });
    expect(screen.getByTestId("canvas-drag-ghost")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await act(async () => { fireEvent.pointerUp(window, { clientX: 600, clientY: 500, pointerId: 7 }); });
    expect(ops.listItemNodes(doc)).toHaveLength(2);

    fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 8, pointerType: "mouse" });
    fireEvent.pointerMove(window, { clientX: 600, clientY: 500, pointerId: 8 }); fireEvent.pointerUp(window, { clientX: 600, clientY: 500, pointerId: 8 });
    await waitFor(() => expect(ops.listItemNodes(doc)).toHaveLength(3));
    expect([ops.listItemNodes(doc)[2]!.left, ops.listItemNodes(doc)[2]!.top]).toEqual([100, 100]);

    fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 9, pointerType: "mouse" });
    const off = vi.spyOn(window, "removeEventListener");
    unmount();
    expect(off.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(["pointermove", "pointerup", "pointercancel"]));
    off.mockRestore();
  });

  it("handles group-into-frame bounds, pinned panel Fit, peer-locked text editor, phone pinch/toolbar, and inspector fade", async () => {
    const img = FIXTURES.image; stubFetch({ [img.id]: img });
    const doc = createCanvasDoc(), c = ops.placeItem(doc, { itemId: img.id, itemKind: "image", x: 0, y: 0, width: 100, height: 100, cache: { title: "Syn card" } }, LOCAL);
    groupNodes(doc, [c], "Syn group", LOCAL);
    const frame = createFrame(doc, { makeType: "ad", presetId: "custom", x: 400, y: 0, width: 300, height: 300, name: "Syn frame" }, LOCAL);
    const origBounds = listGroups(doc)[0]!.bounds;
    const { host } = renderHost(doc);
    dragNode(`canvas-node-${c}`, [500, 400], [900, 400], { pointerId: 1, steps: [[600, 400], [800, 400], [900, 400]] });
    await waitFor(() => expect(frameChildren(doc, frame).map((n) => n.id)).toEqual([c]));
    expect(listGroups(doc)[0]).toMatchObject({ bounds: origBounds, memberIds: [] });
    undoKey(host);
    await waitFor(() => expect(frameChildren(doc, frame)).toEqual([]));
    expect(listGroups(doc)[0]).toMatchObject({ bounds: origBounds, memberIds: [c] });
    cleanup();

    const d2 = createCanvasDoc();
    pinLivePanel(d2, { libraryId: "syn-lib", version: 1, source: "export default 1", targetIds: [], x: 6000, y: 3000, width: 400, height: 300 }, LOCAL);
    renderHost(d2); fireEvent.click(moreTool("canvas-tool-fit"));
    const m = /translate\((-?[\d.e+]+)px, (-?[\d.e+]+)px\) scale\(([\d.e+-]+)\)/.exec(worldTransform())!;
    const sx = Number(m[1]) + 6000 * Number(m[3]), sy = Number(m[2]) + 3000 * Number(m[3]);
    expect(sx > 0 && sx < DEFAULT_SIZE.width && sy > 0 && sy < DEFAULT_SIZE.height).toBe(true);
    cleanup();

    const d3 = createCanvasDoc(), bf = createFrame(d3, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const t1 = addText(d3, { frameId: bf, text: "Before", x: 100, y: 100, width: 480, height: 110 }, LOCAL);
    const t2 = addText(d3, { frameId: bf, text: "Other", x: 100, y: 400, width: 480, height: 110 }, LOCAL);
    renderHost(d3, { initialViewport: { x: 500, y: 400, zoom: 0.25 } });
    fireEvent.doubleClick(screen.getByTestId(`maker-node-${t1}`));
    act(() => setLocked(d3, [t1], true, SERVER)); pickNode(`maker-node-${t2}`);
    expect(screen.queryByTestId(`maker-text-editor-${t1}`)).toBeNull();
    act(() => setLocked(d3, [t1], false, SERVER));
    fireEvent.doubleClick(screen.getByTestId(`maker-node-${t1}`));
    fireEvent.change(screen.getByTestId(`maker-text-editor-${t1}`), { target: { value: "Draft" } });
    act(() => setLocked(d3, [t1], true, SERVER)); pickNode(`maker-node-${t2}`);
    expect((screen.getByTestId(`maker-text-editor-${t1}`) as HTMLTextAreaElement).value).toBe("Draft");
    expect(screen.getByTestId("canvas-error").textContent).toMatch(/locked/i);
    cleanup();

    const d4 = createCanvasDoc(), n4 = ops.placeItem(d4, { itemId: "i", itemKind: "image", x: 150, y: 100, width: 100, height: 100, cache: { title: "A" } }, LOCAL);
    const f4 = createFrame(d4, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const h4 = renderHost(d4, { viewportSize: { width: 390, height: 844 }, initialViewport: { x: 0, y: 0, zoom: 1 } }).host;
    const bar = screen.getByTestId("canvas-toolbar");
    expect([...bar.querySelectorAll("button")].map((b) => b.dataset.testid)).toEqual(["canvas-tool-zoom", "canvas-tool-new-frame", "canvas-tool-more", "canvas-tool-settings"]);
    for (const b of bar.querySelectorAll("button")) expect(b.className).toMatch(/\b(size-11|h-11)\b/);
    touchPtr("pointerDown", screen.getByTestId(`canvas-node-${n4}`), 1, 150, 100);
    touchPtr("pointerDown", h4, 2, 250, 100); touchPtr("pointerMove", h4, 2, 350, 100);
    touchPtr("pointerUp", h4, 2, 350, 100); touchPtr("pointerUp", h4, 1, 150, 100);
    expect([worldTransform(), ops.listItemNodes(d4)[0]!.left]).toEqual(["translate(-150px, -100px) scale(2)", 150]);

    pickNode(`maker-frame-${f4}`, 3); fireEvent.click(screen.getByTestId("maker-inspector-open"));
    expect(screen.getByTestId("maker-inspector-close").querySelector("svg")?.getAttribute("class")).toContain("lucide-x");
    cleanup();

    expect([moreBelow({ scrollTop: 0, scrollHeight: 300, clientHeight: 300 }), moreBelow({ scrollTop: 0, scrollHeight: 500, clientHeight: 300 }), bottomFadeMask(false), bottomFadeMask(true)?.maskImage]).toEqual([false, true, undefined, "linear-gradient(to bottom, #000 calc(100% - 24px), transparent)"]);
    let height = 300;
    function Probe() {
      const { ref, more } = useMoreBelow<HTMLDivElement>(), [rows, setRows] = useState(1);
      return <><div ref={(el) => { if (el) Object.defineProperties(el, { scrollHeight: { get: () => height, configurable: true }, clientHeight: { value: 300, configurable: true } }); ref(el); }} data-testid="scroller" data-more={more || undefined}>{rows}</div><button type="button" onClick={() => setRows((r) => r + 1)}>add</button></>;
    }
    render(<Probe />);
    expect(screen.getByTestId("scroller").dataset.more).toBeUndefined();
    height = 600; fireEvent.click(screen.getByText("add"));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.getByTestId("scroller").dataset.more).toBe("true");
  });
});

describe("viewport/cull/pinch/marquee maths and fileIn flight", () => {
  it("computes viewport, cull, pinch, and marqueeHits accurately", () => {
    const v = { x: 120, y: -40, zoom: 2.5 };
    expect(screenToWorld(v, worldToScreen(v, { x: 33, y: -7 }))).toEqual({ x: 33, y: -7 });
    expect(worldToScreen(zoomAt(v, 0.5, { x: 300, y: 200 }), screenToWorld(v, { x: 300, y: 200 })).x).toBeCloseTo(300);
    const doc = createCanvasDoc();
    for (const x of [0, 800, 900, 5000]) placeCard(doc, x, 0);
    expect(cullNodes(ops.listItemNodes(doc), { x: 500, y: 400, zoom: 1 }, DEFAULT_SIZE).map((n) => n.left)).toEqual([0, 800]);
    expect([lodFor("sheet", 10), lodFor("sheet", 500), lodFor("card", 500), tileSizeFor(100), tileSizeFor(300), tileSizeFor(400)]).toEqual(["dot", "sheet", "card", "small", "medium", "large"]);
    expect(fitViewport(null, DEFAULT_SIZE)).toEqual({ x: 500, y: 400, zoom: 1 });
    const phone = { width: 390, height: 844 }, r = { left: -600, top: -150, right: 600, bottom: 150 }, pv = fitViewport(r, phone);
    expect((worldToScreen(pv, { x: r.right, y: r.bottom }).x - worldToScreen(pv, { x: r.left, y: r.top }).x) / phone.width).toBeGreaterThan(0.85);
    expect(worldToScreen(pv, { x: r.left, y: r.top }).x).toBeCloseTo(fitInsets(phone).left);
    expect(pinchViewport({ x: 100, y: 50, zoom: 1 }, { x: 100, y: 100 }, { x: 200, y: 100 }, { x: 50, y: 100 }, { x: 250, y: 100 }).zoom).toBe(2);
    expect(pinchViewport({ x: 100, y: 50, zoom: 1 }, { x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 0 }, { x: 1000, y: 0 }).zoom).toBe(MAX_ZOOM);
    expect(marqueeHits({ left: -10, right: 10, top: -10, bottom: 10 }, [{ left: 0, top: 0, width: 100, height: 100, id: "frame", type: "frame" }, { left: 0, top: 0, width: 100, height: 100, id: "ref" }])).toEqual(["ref"]);
  });

  it("flies up to FILE_IN_MAX ghosts with stagger, fades under reduced motion, and flies on live canvas placement only", async () => {
    expect(FLY_MS > 500 && FLY_MS < 1000).toBe(true);
    const makeEl = () => { const el = document.createElement("div"); el.getBoundingClientRect = () => new DOMRect(500, 300, 200, 150); document.body.appendChild(el); return el; };
    expect(await Promise.all([
      fileIn({ from: new DOMRect(20, 20, 80, 80), node: makeEl(), reduced: true }),
      fileIn({ from: new DOMRect(-500, 20, 80, 80), node: makeEl(), reduced: false }),
      fileIn({ from: null, node: makeEl(), reduced: false }),
    ])).toEqual(["faded", "faded", "faded"]);

    const out = await Promise.all(Array.from({ length: 6 }, () => fileIn({ from: new DOMRect(20, 20, 80, 80), node: makeEl(), reduced: false })));
    expect([out.filter((r) => r === "flew").length, out.filter((r) => r === "faded").length, fileInCount()]).toEqual([FILE_IN_MAX, 2, 0]);

    const gone = makeEl(), flight = fileIn({ from: new DOMRect(20, 20, 80, 80), node: gone, reduced: false });
    await vi.waitFor(() => expect(fileInCount()).toBe(1));
    gone.remove();
    expect([await flight, gone.style.opacity, fileInCount()]).toEqual(["none", "", 0]);

    const s = summaryFromItem(FIXTURES.image), doc = createCanvasDoc();
    ops.placeItem(doc, { itemId: s.id, itemKind: s.kind, x: 0, y: 0, cache: cacheFromSummary(s) }, LOCAL);
    const card = document.createElement("div"); card.dataset.testid = "agent-result-card"; card.dataset.itemId = s.id;
    card.getBoundingClientRect = () => new DOMRect(40, 40, 96, 96); document.body.appendChild(card);
    let made = 0;
    const mo = new MutationObserver((recs) => recs.forEach((r) => r.addedNodes.forEach((n) => (n as HTMLElement).dataset?.testid === "file-in-ghost" && made++)));
    mo.observe(document.body, { childList: true });
    const { host } = renderHost(doc, { viewportSize: { width: 1200, height: 800 }, initialViewport: { x: 600, y: 400, zoom: 1 } });
    await act(async () => new Promise((r) => setTimeout(r, 30)));
    expect(made).toBe(0);
    let second = "";
    act(() => { second = ops.placeItem(doc, { itemId: s.id, itemKind: s.kind, x: 400, y: 0, cache: cacheFromSummary(s) }, LOCAL); });
    await act(async () => new Promise((r) => setTimeout(r, FILE_IN_STAGGER_MS + 20)));
    expect(made).toBe(1);
    await act(async () => new Promise((r) => setTimeout(r, FLY_MS + 300)));
    act(() => ops.deleteNodes(doc, [second], LOCAL));
    undoKey(host);
    act(() => ops.placeItem(doc, { itemId: "other", itemKind: "image", x: 900, y: 0, cache: cacheFromSummary(s) }, LOCAL));
    await act(async () => new Promise((r) => setTimeout(r, 80)));
    mo.disconnect();
    expect(made).toBe(1);
  });
});
