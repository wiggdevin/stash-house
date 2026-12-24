import { addLayer, addShape, addText, createCanvasDoc, createFrame, frameChildren, getFrame, groupNodes, listFrames, listGroups, LOCAL, ops, remove, renameGroup, resizeFrame, setGroup, setLocked, setReference, ungroup } from "@stash/doc";
import { type ItemKind, REFERENCE_NOTE_MAX, REFERENCE_ROLES } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { RemixPopover } from "@/agent-ui/RemixPopover";
import { __resetAgentStores } from "@/agent-ui/store";
import { dockThreadActions } from "@/agent-ui/thread-actions";
import { CanvasHost } from "@/canvas/CanvasHost";
import { ReferenceEditor } from "@/canvas/ReferenceEditor";
import { summaryFromItem } from "@/canvas/summary";
import { hideToast, showToast, Toaster } from "@/library/Toast";
import { motionPlayer } from "@/maker/motion/player";
import { setFrameBuiltView } from "@/maker/site/frame-view";
import { __resetInteract, getActivePreview } from "@/maker/site/interact";
import { siteKey } from "@/maker/site/useSite";
import { CONV, controlledBody, fixture, json, mockFetch, ndjson } from "../agent/ui/helpers";
import { dragNode, renderHost } from "./helpers";
import { moreTool } from "./more-tool";

const el = screen.getByTestId;
const button = (name: string) => screen.getByRole("button", { name });
const card = (id: string) => el(`canvas-node-${id}`);
const titleInput = () => screen.getByRole("textbox", { name: "Group title" });
const noteInput = () => screen.getByRole("textbox", { name: "Reference note" });
const rename = (value: string) => { fireEvent.change(titleInput(), { target: { value } }); fireEvent.keyDown(titleInput(), { key: "Enter" }); };
const place = (doc: ReturnType<typeof createCanvasDoc>, x: number, kind: ItemKind = "image") =>
  ops.placeItem(doc, { itemId: `study-${x}`, itemKind: kind, x, y: 0, width: 100, height: 100, cache: { title: `Study ${x}` } }, LOCAL);
const kitPart = (doc: ReturnType<typeof createCanvasDoc>) =>
  ops.explode(doc, ops.placeItem(doc, { itemId: "kit", itemKind: "design-kit", x: -400, y: 0, width: 100, height: 100, parts: ["palette"], cache: { title: "Kit" } }, LOCAL), LOCAL)[0]!;
const resetPoint = () => { cleanup(); __resetAgentStores(); localStorage.clear(); };

function dragCards(host: HTMLElement, ids: string[], from: number, to: number) {
  ids.forEach((id, i) => fireEvent.keyDown(card(id), { key: "Enter", shiftKey: i > 0 }));
  fireEvent.pointerDown(card(ids[0]!), { button: 0, pointerId: 3, clientX: from, clientY: 400 });
  fireEvent.pointerMove(host, { pointerId: 3, clientX: to, clientY: 400 });
  const highlight = document.querySelector('[data-testid^="reference-group-"].bg-brand\\/10')?.getAttribute("data-testid");
  fireEvent.pointerUp(host, { pointerId: 3, clientX: to, clientY: 400 });
  return highlight;
}

afterEach(() => { cleanup(); motionPlayer().close(); vi.unstubAllGlobals(); __resetAgentStores(); localStorage.clear(); delete window.stash; });

describe("reference notes, pins, and reference groups", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const item = FIXTURES.image;
      if (url.endsWith("/api/items/" + item.id)) return Response.json({ item });
      if (url.includes("/api/items?")) return Response.json({ items: [summaryFromItem(item)], pageInfo: { total: 1, nextCursor: null } });
      return new Response(null, { status: 404 });
    }));
  });

  it("reloads failed replacements, and a press on a toast leaves the editor open", async () => {
    const real = fetch, close = vi.fn(), run = vi.fn();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(null, { status: 500 })).mockImplementation(real));
    const doc = createCanvasDoc(), id = place(doc, 0), node = ops.listItemNodes(doc).find((n) => n.id === id)!;
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ReferenceEditor node={node} vp={{ x: 0, y: 0, zoom: 1 }} size={{ width: 1000, height: 800 }} readOnly={false} replacing close={close} save={vi.fn()} replace={vi.fn()} /><Toaster />
    </QueryClientProvider>);
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn’t load items.");
    fireEvent.click(button("Try again"));
    expect(await screen.findByText(FIXTURES.image.title)).toBeTruthy();
    act(() => showToast({ message: "Removed", action: { label: "Undo", run } }));
    const undo = screen.getByText("Undo");
    fireEvent.pointerDown(undo); fireEvent.click(undo);
    expect(run).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    fireEvent.pointerDown(document.body); fireEvent.click(document.body);
    expect(close).toHaveBeenCalled();
    act(() => hideToast());
  });

  it.each(["video", "gif", "image", "palette"] as const)("edits, cancels, and clears a %s reference note and role", async (kind) => {
    const doc = createCanvasDoc(), id = place(doc, 0, kind);
    renderHost(doc);
    fireEvent.doubleClick(card(id));
    expect([noteInput().getAttribute("maxlength"), screen.getAllByRole("option").length]).toEqual([String(REFERENCE_NOTE_MAX), REFERENCE_ROLES.length + 1]);
    fireEvent.change(noteInput(), { target: { value: "  Bold peaks  " } });
    fireEvent.change(screen.getByRole("combobox", { name: "Role" }), { target: { value: "chart" } });
    fireEvent.click(button("Save"));
    expect(ops.listItemNodes(doc)[0]).toMatchObject({ referenceNote: "Bold peaks", referenceRole: "chart" });
    const pin = button("Edit reference for Study 0");
    expect([card(id).contains(pin), card(id).getAttribute("aria-label")]).toEqual([true, expect.stringMatching(/chart/i)]);
    fireEvent.click(pin);
    expect((noteInput() as HTMLTextAreaElement).value).toBe("Bold peaks");
    const near = REFERENCE_NOTE_MAX * 0.8;
    fireEvent.change(noteInput(), { target: { value: "x".repeat(near - 1) } }); expect(noteInput().hasAttribute("aria-describedby")).toBe(false);
    fireEvent.change(noteInput(), { target: { value: "x".repeat(near) } });
    expect(document.getElementById(noteInput().getAttribute("aria-describedby")!)?.textContent).toBe(`${near} / ${REFERENCE_NOTE_MAX}`);
    fireEvent.change(noteInput(), { target: { value: "Discard" } }); fireEvent.keyDown(noteInput(), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(ops.listItemNodes(doc)[0]!.referenceNote).toBe("Bold peaks");
    fireEvent.click(pin); fireEvent.click(button("Clear"));
    expect([screen.queryByRole("button", { name: /Edit reference/ }), ops.listItemNodes(doc)[0]!.referenceRole]).toEqual([null, undefined]);
  });

  it("protects peer edits, allows copying conflicting draft, and manages grouping/transfer/rename/ungroup", async () => {
    const doc = createCanvasDoc(), a = place(doc, -250), b = place(doc, -100), c = place(doc, 300);
    const { host } = renderHost(doc);
    act(() => { setReference(doc, a, { referenceRole: "motion" }, "agent:peer"); });
    fireEvent.click(button("Edit reference for Study -250"));
    fireEvent.change(noteInput(), { target: { value: "My draft" } });
    act(() => { setReference(doc, a, { referenceNote: "Peer note" }, "agent:peer"); });
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      fireEvent.click(button("Copy draft"));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("My draft"));
      expect(ops.listItemNodes(doc).find((n) => n.id === a)!.referenceNote).toBe("Peer note");
    } finally { Reflect.deleteProperty(navigator, "clipboard"); }
    fireEvent.keyDown(noteInput(), { key: "Escape" });

    dragNode("canvas-host", [100, 300], [460, 520], { pointerId: 1 });
    fireEvent.keyDown(host, { key: "g", ctrlKey: true });
    expect(titleInput()).toBe(document.activeElement);
    rename("Motion");
    const g = listGroups(doc)[0]!.id;
    expect(listGroups(doc)[0]).toMatchObject({ name: "Motion", memberIds: [a, b] });
    fireEvent.click(button("Rename group Motion"));
    act(() => renameGroup(doc, g, "Peer", "agent:peer"));
    fireEvent.blur(titleInput());
    expect(listGroups(doc)[0]!.name).toBe("Peer");
    fireEvent.click(button("Rename group Peer")); rename("Waveforms");
    fireEvent.click(button("Ungroup Waveforms"));
    expect(listGroups(doc)).toEqual([]);

    groupNodes(doc, [a, b], "A", LOCAL);
    const second = groupNodes(doc, [c], "B", LOCAL), orig = listGroups(doc);
    expect(dragCards(host, [a, b], 250, 810)).toBe("reference-group-" + second);
    expect([listGroups(doc)[1]!.memberIds, listGroups(doc)[0]!.bounds]).toEqual([expect.arrayContaining([a, b, c]), orig[0]!.bounds]);
    fireEvent.keyDown(host, { key: "z", ctrlKey: true });
    expect(listGroups(doc)).toEqual(orig);

    fireEvent.keyDown(host, { key: "Escape" });
    dragNode(`canvas-node-${a}`, [250, 400], [550, 100], { pointerId: 1 });
    expect(ops.listItemNodes(doc).find((n) => n.id === a)?.parentId).toBeNull();
    fireEvent.keyDown(card(b), { key: "Enter" }); fireEvent.click(button("Remove from group"));
    expect(listGroups(doc)[0]!.memberIds).toEqual([]);
  });

  it("handles touch grouping, replace item, dissolved group Make motion, locked/attached-part guards, and framed references", async () => {
    const doc = createCanvasDoc(), a = place(doc, -70), b = place(doc, 70);
    const { host } = renderHost(doc, { viewportSize: { width: 390, height: 800 } });
    const tap = (id: string) => { fireEvent.pointerDown(card(id), { button: 0, pointerType: "touch", pointerId: 4 }); fireEvent.pointerUp(host, { pointerType: "touch", pointerId: 4 }); };
    tap(a); fireEvent.click(button("Note")); fireEvent.click(button("Cancel"));
    fireEvent.click(button("Select")); tap(b); fireEvent.click(button("Group")); rename("Refs");
    expect(listGroups(doc)[0]).toMatchObject({ name: "Refs", memberIds: [a, b] });
    cleanup();

    const d2 = createCanvasDoc(), id = place(d2, -50), part = kitPart(d2), other = place(d2, 300);
    const g2 = groupNodes(d2, [other], "Dest", LOCAL);
    setReference(d2, id, { referenceNote: "Keep" }, LOCAL);
    const h2 = renderHost(d2).host;
    dragCards(h2, [id, part], 450, 750);
    expect([listGroups(d2)[0]!.memberIds.includes(id), listGroups(d2)[0]!.memberIds.includes(part)]).toEqual([true, false]);
    expect(el("canvas-error").textContent).toMatch(/attached part/i);
    fireEvent.keyDown(card(id), { key: "Enter" }); fireEvent.click(button("Replace item"));
    fireEvent.click(await screen.findByText(FIXTURES.image.title));
    await waitFor(() => expect(ops.listItemNodes(d2).find((n) => n.id === id)).toMatchObject({ itemId: FIXTURES.image.id, parentId: g2, referenceNote: "Keep" }));
    fireEvent.keyDown(card(part), { key: "Enter", shiftKey: true });
    expect((button("Remove from group") as HTMLButtonElement).disabled).toBe(true);
    setLocked(d2, [g2], true, LOCAL);
    let free = ""; act(() => { free = place(d2, -300); });
    expect(dragCards(h2, [free], 200, 760)).toBeUndefined();
    expect(ops.listItemNodes(d2).find((n) => n.id === free)).toMatchObject({ left: 260, parentId: null });
    cleanup();

    const d3 = createCanvasDoc(), imgId = ops.placeItem(d3, { itemId: FIXTURES.image.id, itemKind: "image", x: 0, y: 0, cache: { title: "Test" } }, LOCAL);
    const former = groupNodes(d3, [place(d3, -300)], "Former", LOCAL), peer = createCanvasDoc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(d3)); setGroup(peer, [imgId], former, LOCAL); ungroup(d3, former, LOCAL);
    Y.applyUpdate(d3, Y.encodeStateAsUpdate(peer)); peer.destroy();
    renderHost(d3); fireEvent.keyDown(card(imgId), { key: "Enter" }); fireEvent.click(moreTool("canvas-tool-motion"));
    await waitFor(() => expect(listFrames(d3)).toHaveLength(1));
    cleanup();

    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const d4 = createCanvasDoc(), adId = createFrame(d4, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    const heroId = addLayer(d4, { frameId: adId, name: "Hero", itemId: "hero", itemKind: "image", mediaKind: "image", media: { root: "library", path: "hero.png" }, width: 300, height: 200 }, LOCAL);
    const textId = addText(d4, { frameId: adId, text: "Headline", width: 300, height: 60 }, LOCAL);
    const h4 = renderHost(d4, { viewportSize: { width: 390, height: 800 } }).host;
    const press = (k: string) => { fireEvent.pointerDown(el("maker-node-" + k), { pointerId: 1, button: 0 }); fireEvent.pointerUp(h4, { pointerId: 1, button: 0 }); };
    press(heroId); fireEvent.click(button("Note"));
    fireEvent.change(noteInput(), { target: { value: "Soft shadows" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Role" }), { target: { value: "branding" } });
    fireEvent.click(button("Save"));
    expect(frameChildren(d4, adId).find((n) => n.id === heroId)).toMatchObject({ referenceNote: "Soft shadows", referenceRole: "branding" });
    press(heroId); fireEvent.doubleClick(h4); expect((noteInput() as HTMLTextAreaElement).value).toBe("Soft shadows");
    fireEvent.click(button("Cancel")); press(textId); fireEvent.doubleClick(h4);
    expect(el("maker-text-editor-" + textId)).toBeTruthy();
    cleanup();

    const sDoc = createCanvasDoc(), makeId = "m_" + "a".repeat(32);
    const siteId = createFrame(sDoc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0, makeId }, LOCAL);
    const sHero = addLayer(sDoc, { frameId: siteId, name: "Hero", itemId: "hero", itemKind: "image", mediaKind: "image", media: { root: "library", path: "hero.png" }, width: 300, height: 200 }, LOCAL);
    setReference(sDoc, sHero, { referenceRole: "layout" }, LOCAL);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(siteKey(makeId), { makeId, canvasId: "studies", frameId: siteId, rev: 1, title: "Sample", pages: [{ path: "index", file: "index.html", title: "Home" }], versions: [], spec: null, lastExport: null });
    render(<QueryClientProvider client={client}><CanvasHost canvasId="studies" doc={sDoc} viewportSize={{ width: 1000, height: 800 }} initialViewport={{ x: 500, y: 400, zoom: 1 }} /></QueryClientProvider>);
    expect(button("Edit reference for Hero")).toBeTruthy();
    try {
      act(() => setFrameBuiltView(siteId, true));
      expect(screen.queryByRole("button", { name: "Edit reference for Hero" })).toBeNull();
      fireEvent.doubleClick(el("maker-frame-built-" + siteId));
      expect(getActivePreview()).toMatchObject({ frameId: siteId, page: "index" });
    } finally { act(() => { __resetInteract(); setFrameBuiltView(siteId, false); }); }
  });
});

describe("canvas point and box marks", () => {
  const send = () => fireEvent.keyDown(el("agent-composer"), { key: "Enter" });
  const draft = () => (el("agent-composer") as HTMLTextAreaElement).value;
  const message = "Put an X here", scope = { type: "canvas", canvasId: "point" } as const;
  const conversation = { id: CONV, scope: "canvas:point", title: "Other chat", createdAt: "", updatedAt: "" };

  async function arm(zoom = 1, reply: () => Response | Promise<Response> = () => ndjson(fixture("chat-run.ndjson"))) {
    const http = mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), [`GET /api/agent/conversations/${CONV}`]: () => json({ conversation, messages: [] }), "POST /api/agent/chat": reply });
    const doc = createCanvasDoc(), frameId = createFrame(doc, { makeType: zoom === 2 ? "motion" : "ad", presetId: "custom", width: 840, height: 600, x: -180, y: -25 }, LOCAL);
    const dot = { frameId, shape: "ellipse" as const, x: 620, y: 296, width: 44, height: 44 };
    const below = addShape(doc, dot, LOCAL), layerId = addShape(doc, dot, LOCAL);
    setLocked(doc, [addShape(doc, dot, LOCAL)], true, LOCAL);
    const viewport = { x: 451, y: 332, zoom };
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><CanvasHost canvasId="point" doc={doc} initialViewport={viewport} viewportSize={{ width: 1440, height: 900 }} /></QueryClientProvider>);
    const host = el("canvas-host"); host.getBoundingClientRect = () => new DOMRect(27, 39, 1440, 900);
    const frame = el(`maker-frame-${frameId}`), pointer = { pointerId: 1, button: 0, clientX: 27 + viewport.x + 42 * zoom, clientY: 39 + viewport.y - 7 * zoom };
    fireEvent.pointerDown(frame, pointer); fireEvent.pointerUp(host, pointer);
    fireEvent.click(el("agent-dock-toggle"));
    await waitFor(() => expect(el("agent-dock").dataset.thread).toBe("empty"));
    fireEvent.change(el("agent-composer"), { target: { value: message } });
    const snapshot = () => [getFrame(doc, frameId), ...frameChildren(doc, frameId)], before = snapshot();
    fireEvent.click(el("agent-point"));
    return { doc, frameId, layerId, below, pointer, host, surface: el("canvas-point-surface"), frame, snapshot, before, requests: () => http.find("POST", "/api/agent/chat").map((c) => c.body) };
  }

  async function placePoint(...args: Parameters<typeof arm>) {
    const f = await arm(...args);
    fireEvent.pointerDown(f.surface, f.pointer); fireEvent.pointerUp(f.surface, f.pointer);
    expect([f.snapshot(), f.frame.dataset.selected]).toEqual([f.before, "true"]);
    expect(el("agent-point-chip").textContent).toContain("642, 318");
    return f;
  }

  it("serializes point request at 1x/0.75x/2x, sends once, and handles Escape/motion/threads", async () => {
    const f1 = await placePoint(1);
    send(); await waitFor(() => expect(f1.requests()).toHaveLength(1));
    expect(JSON.stringify(f1.requests()[0]).replaceAll(f1.frameId, "FRAME").replaceAll(f1.layerId, "DOT")).toMatchInlineSnapshot(`"{"scope":{"type":"canvas","canvasId":"point"},"message":"Put an X here","context":{"surface":"canvas","selectedNodeIds":["FRAME"],"itemIds":[],"viewport":{"x":451,"y":332,"zoom":1},"visible":{"x":-363,"y":-308,"width":912,"height":720}},"model":"claude-opus-5-6","mark":{"frameId":"FRAME","width":840,"height":600,"x":642,"y":318,"layerId":"DOT"},"autonomous":true}"`);
    resetPoint();

    for (const zoom of [0.75, 2]) {
      const f = await placePoint(zoom);
      send(); await waitFor(() => expect(screen.queryByTestId("agent-point-chip")).toBeNull());
      expect(f.requests()[0]).toMatchObject({ context: { selectedNodeIds: [f.frameId] }, mark: { frameId: f.frameId, layerId: f.layerId, width: 840, height: 600, x: 642, y: 318 } });
      fireEvent.change(el("agent-composer"), { target: { value: "Next" } }); send();
      await waitFor(() => expect(f.requests()).toHaveLength(2));
      expect(f.requests()[1]).not.toHaveProperty("mark");
      resetPoint();
    }

    const { doc, frameId, layerId, pointer, host } = await placePoint(2);
    render(<QueryClientProvider client={new QueryClient()}><RemixPopover sources={[{ itemId: "u_a", part: null }]} placement="down" /></QueryClientProvider>);
    fireEvent.click(el("remix-button")); fireEvent.keyDown(el("remix-prompt-input"), { key: "Escape" });
    expect([screen.queryByTestId("remix-prompt"), el("agent-point-chip").textContent]).toEqual([null, expect.stringContaining("642, 318")]);

    act(() => motionPlayer().open("point", frameId, 4, 1)); expect(screen.queryByTestId("agent-point")).toBeNull();
    act(() => motionPlayer().close());
    fireEvent.click(el("agent-point-chip")); fireEvent.click(el("agent-point"));
    expect(el("agent-point").getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(host, { key: "Escape" });
    expect([el("agent-point").getAttribute("aria-pressed"), el(`maker-frame-${frameId}`).dataset.selected]).toEqual(["false", "true"]);

    const left = () => frameChildren(doc, frameId).find((n) => n.id === layerId)!.left, start = left();
    fireEvent.pointerDown(el(`maker-node-${layerId}`), pointer);
    fireEvent.pointerMove(host, { ...pointer, clientX: pointer.clientX + 60 }); fireEvent.pointerUp(host, { ...pointer, clientX: pointer.clientX + 60 });
    expect(left()).toBeGreaterThan(start);

    fireEvent.click(el("agent-point")); fireEvent.pointerDown(el("canvas-point-surface"), pointer); fireEvent.pointerUp(el("canvas-point-surface"), pointer);
    await act(async () => expect(await dockThreadActions(scope)!.open(conversation)).toBe("opened"));
    expect(screen.queryByTestId("agent-point-chip")).toBeNull();
    fireEvent.click(el("agent-point")); fireEvent.pointerDown(el("canvas-point-surface"), pointer); fireEvent.pointerUp(el("canvas-point-surface"), pointer);
    act(() => dockThreadActions(scope)!.newChat());
    expect(screen.queryByTestId("canvas-point")).toBeNull();
  }, 10_000);

  it("handles stale mark refusal, HTTP 400/409 retry, Stop cancel, replacement mark, box drag, clamping, and gestures", async () => {
    for (const change of ["delete", "resize"] as const) {
      const { doc, frameId, requests } = await placePoint();
      act(() => (change === "delete" ? remove(doc, [frameId], LOCAL) : resizeFrame(doc, frameId, { width: 900 }, LOCAL)));
      send(); expect([el("agent-send-notice").textContent, requests().length, draft()]).toEqual([expect.stringMatching(/frame/i), 0, message]);
      resetPoint();
    }
    for (const status of [400, 409] as const) {
      let count = 0;
      const { requests } = await placePoint(1, () => (count++ ? ndjson(fixture("chat-run.ndjson")) : json({ type: "error", code: status === 409 ? "busy" : "bad_input", message: "Frame changed" }, status)));
      send(); await waitFor(() => expect(draft()).toBe(message));
      send(); await waitFor(() => expect(screen.queryByTestId("agent-point-chip")).toBeNull());
      expect(requests()[1]).toHaveProperty("mark.x", 642);
      resetPoint();
    }
    const body = controlledBody(), s = await placePoint(1, () => ndjson(body.body));
    send(); await waitFor(() => expect(s.requests()).toHaveLength(1));
    await act(async () => { fireEvent.click(el("agent-stop")); });
    expect([body.cancelled, draft()]).toEqual([true, ""]);
    resetPoint();

    let finish!: (r: Response) => void;
    const r = await placePoint(1, () => new Promise<Response>((res) => { finish = res; }));
    send(); await waitFor(() => expect(r.requests()).toHaveLength(1));
    fireEvent.click(el("agent-point-chip")); fireEvent.click(el("agent-point"));
    const next = { ...r.pointer, clientX: r.pointer.clientX + 80 };
    fireEvent.pointerDown(el("canvas-point-surface"), next); fireEvent.pointerUp(el("canvas-point-surface"), next);
    await act(async () => finish(ndjson(fixture("chat-run.ndjson"))));
    fireEvent.click(await screen.findByTestId("agent-view"));
    expect(el("agent-point-chip").textContent).toContain("722, 318");
    resetPoint();

    // Box directions, clamp + 16 cap, stale box lock, excursion, Escape mid-drag, Space-pan & pinch/two-finger pan.
    const f = await arm(0.75);
    for (const [dx, dy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
      if (screen.queryByTestId("agent-point-chip")) { fireEvent.click(el("agent-point-chip")); fireEvent.click(el("agent-point")); }
      const surf = el("canvas-point-surface"), corner = (sg: number) => ({ ...f.pointer, clientX: f.pointer.clientX + sg * dx * 24, clientY: f.pointer.clientY + sg * dy * 12 });
      fireEvent.pointerDown(surf, corner(-1)); fireEvent.pointerMove(surf, corner(1));
      expect([el("canvas-point").textContent, screen.queryByTestId("canvas-marquee")]).toEqual(["610, 302 · 64 × 32", null]);
      fireEvent.pointerUp(surf, corner(1));
    }
    send(); await waitFor(() => expect(screen.queryByTestId("agent-point-chip")).toBeNull());
    expect(f.requests()[0]).toMatchObject({ mark: { kind: "box", frameId: f.frameId, x: 610, y: 302, w: 64, h: 32, layerIds: [f.layerId, f.below] } });
    resetPoint();

    const c = await arm(1), ids: string[] = [];
    act(() => { for (let i = 0; i < 18; i++) ids.push(addShape(c.doc, { frameId: c.frameId, shape: "ellipse", x: 656, y: 324, width: 12, height: 12 }, LOCAL)); });
    fireEvent.pointerDown(c.surface, c.pointer);
    fireEvent.pointerMove(c.surface, { ...c.pointer, clientX: c.pointer.clientX + 500, clientY: c.pointer.clientY + 400 });
    fireEvent.pointerUp(c.surface, { ...c.pointer, clientX: c.pointer.clientX + 500, clientY: c.pointer.clientY + 400 });
    act(() => setLocked(c.doc, [ids[ids.length - 1]!], true, LOCAL));
    send(); expect(el("agent-send-notice").textContent).toMatch(/box/i);
    act(() => setLocked(c.doc, [ids[ids.length - 1]!], false, LOCAL));
    send(); await waitFor(() => expect(c.requests()).toHaveLength(1));
    expect(c.requests()[0]).toHaveProperty("mark", expect.objectContaining({ x: 642, y: 318, w: 198, h: 282, layerIds: ids.reverse().slice(0, 16) }));
    resetPoint();

    const g = await arm(2);
    fireEvent.pointerDown(g.surface, g.pointer); fireEvent.pointerMove(g.surface, { ...g.pointer, clientX: g.pointer.clientX + 70 }); fireEvent.pointerUp(g.surface, { ...g.pointer, clientX: g.pointer.clientX + 4 });
    expect(el("agent-point-chip").textContent).toBe("644, 318");
    fireEvent.click(el("agent-point-chip")); fireEvent.click(el("agent-point"));
    const s2 = el("canvas-point-surface");
    fireEvent.pointerDown(s2, g.pointer); fireEvent.pointerMove(s2, { ...g.pointer, clientX: g.pointer.clientX + 40, clientY: g.pointer.clientY + 30 });
    fireEvent.keyDown(g.host, { key: "Escape" }); fireEvent.pointerUp(s2, { ...g.pointer, clientX: g.pointer.clientX + 40, clientY: g.pointer.clientY + 30 });
    expect([!!el("canvas-point-surface"), screen.queryByTestId("canvas-point")]).toEqual([true, null]);
    fireEvent.keyDown(g.host, { key: " " }); fireEvent.pointerDown(s2, g.pointer); fireEvent.pointerMove(g.host, { ...g.pointer, clientX: g.pointer.clientX + 60 }); fireEvent.pointerUp(g.host, g.pointer); fireEvent.keyUp(g.host, { key: " " });
    expect(el("canvas-world").style.transform).toBe("translate(511px, 332px) scale(2)");
    resetPoint();

    const t = await arm(1), f1t = { ...t.pointer, pointerType: "touch" }, f2t = { ...f1t, pointerId: 2, clientX: f1t.clientX + 125 };
    fireEvent.pointerDown(t.surface, f1t); fireEvent.pointerMove(t.surface, { ...f1t, clientX: f1t.clientX + 25 });
    fireEvent.pointerDown(t.surface, f2t); expect(screen.queryByTestId("canvas-point")).toBeNull();
    fireEvent.pointerMove(t.surface, { ...f1t, clientX: f1t.clientX + 25, clientY: f1t.clientY + 40 });
    fireEvent.pointerMove(t.host, { ...f2t, clientY: f2t.clientY + 40 });
    fireEvent.pointerUp(t.host, f2t); fireEvent.pointerUp(t.surface, { ...f1t, clientX: f1t.clientX + 25 });
    expect(el("canvas-world").style.transform).toBe("translate(451px, 372px) scale(1)");
    fireEvent.pointerDown(t.surface, f1t); fireEvent.pointerDown(t.surface, { ...f1t, pointerId: 2, clientX: f1t.clientX + 100 });
    fireEvent.pointerMove(t.host, { ...f1t, pointerId: 2, clientX: f1t.clientX + 200 });
    fireEvent.pointerUp(t.host, { ...f1t, pointerId: 2 }); fireEvent.pointerUp(t.surface, f1t);
    expect([el("canvas-world").style.transform, screen.queryByTestId("agent-point-chip")]).toEqual([expect.stringContaining("scale(2)"), null]);
  }, 10_000);
});
