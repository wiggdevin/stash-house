import { addCard, addLayer, addText, createCanvasDoc, createFrame, frameChildren, getFrame, listCards, LOCAL, ops, partsOf, setCardFields } from "@stash/doc";
import type { StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { itemQueryKey } from "@/canvas/CanvasNode";
import { FrameLayer } from "@/maker-canvas/FrameLayer";
import { boxOf, dragNode, pickNode, placeCard, renderHost, stubFetch, undoKey } from "./helpers";
import { moreTool } from "./more-tool";

const HELD = "did nothing while a drag was held. Try again.";
const STALE = "Resize: someone else moved or resized this. Release and try again.";
const kit = FIXTURES["design-kit"];
const withPalette = (hex: string) => ({ ...kit, payload: { ...kit.payload, palette: [{ name: "Ink", hex, role: "text", usage: null }] } }) as StashItem;
const nodeMap = (doc: Y.Doc, id: string) => doc.getMap<Y.Map<unknown>>("artboards").get(id)!;
const pull = (to: Y.Doc, from: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), "server");
const peerPair = () => {
  const a = createCanvasDoc(), b = createCanvasDoc();
  a.on("update", (u: Uint8Array, o: unknown) => o !== "peer" && Y.applyUpdate(b, u, "peer"));
  b.on("update", (u: Uint8Array, o: unknown) => o !== "peer" && Y.applyUpdate(a, u, "peer"));
  return { a, b };
};
const holdDrag = (id: string, testId = `canvas-node-${id}`, x0 = 500) =>
  dragNode(testId, [x0, 400], [x0 + 60, 400], { pointerId: 1, release: false, steps: [[x0 + 20, 400], [x0 + 60, 400]] });

beforeEach(() => { stubFetch(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete window.stash; });

describe("held drag guards, peer conflicts, undo steps, and detach races", () => {
  it("blocks keys/toolbar/text/sheet controls during held drag, ends stationary press, and keeps refused draft", async () => {
    const doc = createCanvasDoc(), a = placeCard(doc, 0, 0, { width: 200, height: 200 });
    const { host } = renderHost(doc);
    pickNode(`canvas-node-${a}`); fireEvent.keyDown(host, { key: "ArrowRight" });
    expect(ops.listItemNodes(doc)[0]!.left).toBe(10);

    holdDrag(a, `canvas-node-${a}`, 510);
    for (const [key, what] of [[{ key: "d", metaKey: true }, "Duplicate"], [{ key: "Delete" }, "Delete"], [{ key: "Backspace" }, "Delete"], [{ key: "ArrowRight" }, "Move"], [{ key: "z", metaKey: true }, "Undo"], [{ key: "z", metaKey: true, shiftKey: true }, "Redo"]] as const) {
      fireEvent.keyDown(host, { ...key, repeat: true });
      fireEvent.keyDown(host, key);
      expect(screen.getByTestId("canvas-error").textContent).toBe(`${what} ${HELD}`);
    }
    fireEvent.pointerMove(host, { clientX: 600, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 600, clientY: 400, pointerId: 1 });
    expect(ops.listItemNodes(doc)[0]!.left).toBe(100);
    undoKey(host); expect(ops.listItemNodes(doc)[0]!.left).toBe(10);
    undoKey(host); expect(ops.listItemNodes(doc)[0]!.left).toBe(0);

    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    for (const key of ["Alt", "Shift", "Meta"]) fireEvent.keyDown(host, { key });
    fireEvent.pointerMove(host, { clientX: 560, clientY: 400, pointerId: 1 }); fireEvent.pointerUp(host, { clientX: 560, clientY: 400, pointerId: 1 });
    expect(ops.listItemNodes(doc)[0]!.left).toBe(60);

    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 560, clientY: 400, pointerId: 1 });
    fireEvent.keyDown(host, { key: "d", metaKey: true });
    fireEvent.pointerMove(host, { clientX: 620, clientY: 400, pointerId: 1 }); fireEvent.keyDown(window, { key: "Escape" });
    expect(ops.listItemNodes(doc)).toHaveLength(2);
    undoKey(host); expect(ops.listItemNodes(doc)).toHaveLength(1);

    let note = ""; act(() => { note = addCard(doc, { cardKind: "note", title: "Plan", x: 0, y: 0 }, LOCAL); });
    holdDrag(note, `canvas-card-${note}`); fireEvent.keyDown(host, { key: "d", metaKey: true }); fireEvent.keyDown(window, { key: "Escape" });
    expect(listCards(doc).map((n) => n.left)).toEqual([0]);
    cleanup();

    stubFetch({ [FIXTURES.recipe.id]: FIXTURES.recipe });
    const d2 = createCanvasDoc(), frame = createFrame(d2, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const text = addText(d2, { frameId: frame, text: "Before", x: 100, y: 100, width: 600, height: 120 }, LOCAL);
    const other = addText(d2, { frameId: frame, text: "Other", x: 100, y: 600, width: 600, height: 120 }, LOCAL);
    const sheet = ops.placeItem(d2, { itemId: FIXTURES.recipe.id, itemKind: "recipe", x: -250, y: 0, width: 400, height: 300, display: "sheet", cache: { title: "Recipe" } }, LOCAL);
    const card = placeCard(d2, 250, 0, { width: 200, height: 200 });
    const s1 = renderHost(d2);
    const next = await screen.findByTestId("recipe-step-next");
    holdDrag(card, `canvas-node-${card}`, 750); fireEvent.click(next);
    expect(screen.getByTestId("canvas-error").textContent).toBe(`View ${HELD}`);
    fireEvent.pointerUp(s1.host, { clientX: 810, clientY: 400, pointerId: 1 });
    expect((ops.listItemNodes(d2).find((n) => n.id === sheet) as unknown as Record<string, unknown>).viewStep).toBeUndefined();
    cleanup();

    const h2 = renderHost(d2, { initialViewport: { x: 500, y: 400, zoom: 0.25 } }).host;
    holdDrag(card, `canvas-node-${card}`, 560);
    const layer = screen.getByTestId(`maker-node-${text}`);
    layer.focus(); fireEvent.keyDown(layer, { key: "Enter" }); fireEvent.doubleClick(layer);
    expect([screen.queryByTestId(`maker-text-editor-${text}`), screen.getByTestId("canvas-error").textContent]).toEqual([null, expect.stringMatching(/^Text did nothing while a drag was held/)]);
    fireEvent.keyDown(window, { key: "Escape" });

    fireEvent.doubleClick(layer);
    const editor = screen.getByTestId(`maker-text-editor-${text}`) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "Summer" } });
    const origTop = nodeMap(d2, other).get("top");
    fireEvent.pointerDown(screen.getByTestId(`maker-node-${other}`), { button: 0, clientX: 600, clientY: 600, pointerId: 1 });
    if (editor.isConnected) fireEvent.blur(editor);
    for (const y of [620, 660]) fireEvent.pointerMove(h2, { clientX: 600, clientY: y, pointerId: 1 });
    fireEvent.keyDown(window, { key: "Escape" });
    expect([nodeMap(d2, text).get("text"), nodeMap(d2, other).get("top")]).toEqual(["Summer", origTop]);
    cleanup();

    let accept = false; const commits: string[] = [], noop = () => undefined;
    render(<FrameLayer frames={[getFrame(d2, frame)!]} childrenOf={new Map([[frame, frameChildren(d2, frame)]])} selected={new Set([text])} zoom={0.5} view={{ left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 }} editingId={text} dropTargetId={null} guides={[]} onNodeDown={noop} onResizeDown={noop} onEditText={noop} onCancelEdit={noop} onCommitText={(_id, v) => { commits.push(v); return accept ? undefined : false; }} />);
    const ed2 = screen.getByTestId(`maker-text-editor-${text}`) as HTMLTextAreaElement;
    fireEvent.change(ed2, { target: { value: "Draft" } }); fireEvent.keyDown(ed2, { key: "Enter", ctrlKey: true });
    expect(ed2.value).toBe("Draft");
    accept = true; fireEvent.keyDown(ed2, { key: "Enter", ctrlKey: true });
    expect(commits).toEqual(["Draft", "Draft"]);
  });

  it.each([["delete", "Delete"], ["display", "Display"], ["add-note", "New note"], ["add-checklist", "New checklist"], ["lock", "Lock"], ["arrange-front", "Arrange"], ["motion", "Make motion"], ["new-frame", "New frame"], ["explode", "Explode"], ["detach", "Detach"]] as const)("toolbar %s writes nothing during held drag", (tool, what) => {
    const doc = createCanvasDoc();
    let target: string;
    if (tool === "explode" || tool === "detach") {
      const k = ops.placeItem(doc, { itemId: "kit-1", itemKind: "design-kit", x: 0, y: 0, width: 200, height: 200, parts: ["palette", "prompt"], cache: { title: "Kit" } }, LOCAL);
      target = tool === "detach" ? ops.explode(doc, k, LOCAL)[0]! : k;
    } else { placeCard(doc, 300, 0, { width: 200, height: 200 }); target = placeCard(doc, 0, 0, { width: 200, height: 200 }); }
    renderHost(doc);
    const before = JSON.stringify(doc.getMap("artboards").toJSON());
    holdDrag(target);
    if (tool.startsWith("add-") || tool === "new-frame") fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
    fireEvent.click(tool === "new-frame" ? screen.getByTestId("maker-new-frame-board-free") : moreTool(`canvas-tool-${tool}`));
    expect(screen.getByTestId("canvas-error").textContent).toBe(`${what} ${HELD}`);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(JSON.stringify(doc.getMap("artboards").toJSON())).toBe(before);
  });

  it("preserves peer move during card/group/note resize and lone layer drag, ignores non-geometry edits, and shows stale notice", () => {
    const { a: A, b: B } = peerPair(), c = placeCard(A, 0, 0, { width: 200, height: 200 }), d = placeCard(A, 300, 0, { width: 200, height: 200 });
    const { host } = renderHost(A, { viewportSize: { width: 1200, height: 800 }, initialViewport: { x: 600, y: 400, zoom: 1 } });
    pickNode(`canvas-node-${c}`); dragNode(`canvas-node-resize-${c}`, [700, 600], [720, 600], { pointerId: 1, release: false });
    act(() => { nodeMap(B, c).set("name", "Renamed"); });
    expect(screen.queryByTestId("canvas-error")).toBeNull();
    act(() => ops.moveNodes(B, [c], 100, 0, LOCAL));
    expect(screen.getByTestId("canvas-error").textContent).toBe(STALE);
    fireEvent.keyDown(window, { key: "Alt" }); fireEvent.keyUp(window, { key: "Alt" });
    fireEvent.pointerMove(host, { clientX: 730, clientY: 600, pointerId: 1 }); fireEvent.pointerUp(host, { clientX: 730, clientY: 600, pointerId: 1 });
    expect([boxOf(A, c), boxOf(B, c)]).toEqual([{ left: 0, top: -100, width: 220, height: 200 }, { left: 0, top: -100, width: 220, height: 200 }]);

    pickNode(`canvas-node-${c}`); pickNode(`canvas-node-${d}`, 2, { shiftKey: true });
    dragNode("canvas-group-resize", [1000, 500], [1010, 500], { pointerId: 1, release: false });
    const beforeGroup = boxOf(A, c);
    act(() => ops.moveNodes(B, [c], 0, 150, LOCAL));
    expect(screen.getByTestId("canvas-error").textContent).toBe(STALE);
    fireEvent.pointerMove(host, { clientX: 1050, clientY: 500, pointerId: 1 }); fireEvent.pointerUp(host, { clientX: 1050, clientY: 500, pointerId: 1 });
    expect(boxOf(A, c).top).toBeCloseTo(beforeGroup.top + 150);
    expect(boxOf(B, c)).toEqual(boxOf(A, c));

    let note = ""; act(() => { note = addCard(A, { cardKind: "note", title: "Plan", x: 0, y: -300 }, LOCAL); });
    pickNode(`canvas-card-${note}`); dragNode(`canvas-card-resize-${note}`, [740, 200], [760, 200], { pointerId: 1, release: false });
    act(() => void setCardFields(B, note, { title: "Plan B" }, LOCAL));
    fireEvent.pointerMove(host, { clientX: 780, clientY: 200, pointerId: 1 });
    expect(boxOf(A, note).width).toBe(320);
    act(() => ops.moveNodes(B, [note], 100, 0, LOCAL));
    fireEvent.pointerMove(host, { clientX: 800, clientY: 200, pointerId: 1 }); fireEvent.pointerUp(host, { clientX: 800, clientY: 200, pointerId: 1 });
    expect(boxOf(A, note)).toEqual({ left: -40, top: -400, width: 320, height: 200 });
    cleanup();

    const p2 = peerPair(), frame = createFrame(p2.a, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL), f = getFrame(p2.a, frame)!;
    const l = addLayer(p2.a, { frameId: frame, itemId: "fx-image", itemKind: "image", media: { root: "store", path: "uploads/a.jpg" }, mediaKind: "image", x: 200, y: 400, width: 800, height: 600, name: "One" }, LOCAL);
    const h2 = renderHost(p2.a, { viewportSize: { width: 1200, height: 800 }, initialViewport: { x: 600, y: 400, zoom: 0.25 } }).host;
    const sx = 600 + (f.left - f.width / 2 + 600) / 4, sy = 400 + (f.top - f.height / 2 + 700) / 4;
    dragNode(`maker-node-${l}`, [sx, sy], [sx + 30, sy], { pointerId: 1, release: false });
    const moved = boxOf(p2.a, l);
    act(() => ops.moveNodes(p2.b, [l], 0, 200, LOCAL));
    fireEvent.pointerMove(h2, { clientX: sx + 60, clientY: sy, pointerId: 1 }); fireEvent.pointerUp(h2, { clientX: sx + 60, clientY: sy, pointerId: 1 });
    expect([boxOf(p2.a, l).top, boxOf(p2.b, l)]).toEqual([moved.top + 200, boxOf(p2.a, l)]);
  });

  it("separates quick Deletes/Duplicates/New note/sheet clicks, coalesces arrows/typing, and guards stale async undo", async () => {
    stubFetch({ [FIXTURES.link.id]: FIXTURES.link, [FIXTURES.recipe.id]: FIXTURES.recipe, [FIXTURES["font-family"].id]: FIXTURES["font-family"], [FIXTURES.image.id]: FIXTURES.image });
    const doc = createCanvasDoc(), a = placeCard(doc, -300, 0), b = placeCard(doc, 300, 0);
    const { host } = renderHost(doc);
    fireEvent.keyDown(screen.getByTestId(`canvas-node-${a}`), { key: "Enter" }); fireEvent.keyDown(host, { key: "Delete" });
    fireEvent.keyDown(screen.getByTestId(`canvas-node-${b}`), { key: "Enter" }); fireEvent.keyDown(host, { key: "Delete" });
    undoKey(host); expect(ops.listItemNodes(doc).map((n) => n.left)).toEqual([300]);
    undoKey(host); expect(ops.listItemNodes(doc).map((n) => n.left).sort((x, y) => x - y)).toEqual([-300, 300]);

    fireEvent.keyDown(screen.getByTestId(`canvas-node-${a}`), { key: "Enter" });
    fireEvent.keyDown(host, { key: "d", metaKey: true }); fireEvent.keyDown(host, { key: "d", metaKey: true });
    undoKey(host); expect(ops.listItemNodes(doc)).toHaveLength(3); undoKey(host);
    fireEvent.keyDown(screen.getByTestId(`canvas-node-${a}`), { key: "Enter" }); fireEvent.keyDown(host, { key: "Delete" });
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame")); fireEvent.click(screen.getByTestId("canvas-tool-add-note"));
    undoKey(host); expect([listCards(doc).length, ops.listItemNodes(doc).length]).toEqual([0, 1]);
    undoKey(host);

    fireEvent.keyDown(screen.getByTestId(`canvas-node-${a}`), { key: "Enter" });
    fireEvent.keyDown(host, { key: "ArrowRight" });
    await act(async () => { await new Promise((r) => setTimeout(r, 560)); });
    fireEvent.keyDown(host, { key: "ArrowRight", repeat: true }); fireEvent.keyUp(host, { key: "ArrowRight" });
    fireEvent.keyDown(host, { key: "ArrowRight" }); fireEvent.keyUp(host, { key: "ArrowRight" });
    expect(nodeMap(doc, a).get("left")).toBe(-270);
    undoKey(host); expect(nodeMap(doc, a).get("left")).toBe(-280);
    undoKey(host); expect(nodeMap(doc, a).get("left")).toBe(-300);
    cleanup();

    const d2 = createCanvasDoc();
    const link = ops.placeItem(d2, { itemId: FIXTURES.link.id, itemKind: "link", x: -250, y: 0, width: 400, height: 400, display: "sheet" }, LOCAL);
    const recipe = ops.placeItem(d2, { itemId: FIXTURES.recipe.id, itemKind: "recipe", x: 250, y: 0, width: 400, height: 400, display: "sheet" }, LOCAL);
    const font = ops.placeItem(d2, { itemId: FIXTURES["font-family"].id, itemKind: "font-family", x: 0, y: 300, width: 600, height: 600, display: "sheet" }, LOCAL);
    const h2 = renderHost(d2).host;
    fireEvent.click(await screen.findByTestId("recipe-step-next")); fireEvent.click(screen.getByTestId("recipe-step-prev"));
    undoKey(h2); expect(nodeMap(d2, recipe).get("viewStep")).toBe(2);
    for (const el of [await screen.findByTestId("font-sheet-weight-100"), screen.getByTestId("font-sheet-weight-900")]) {
      fireEvent.pointerDown(el, { button: 0, pointerId: 3 }); fireEvent.pointerUp(el, { button: 0, pointerId: 3 }); fireEvent.click(el);
    }
    undoKey(h2); expect(nodeMap(d2, font).get("viewFontWeight")).toBe(100);
    const title = await screen.findByTestId("link-view-title");
    title.focus(); fireEvent.change(title, { target: { value: "D" } });
    await act(async () => { await new Promise((r) => setTimeout(r, 560)); });
    fireEvent.change(title, { target: { value: "Draft" } });
    undoKey(h2); expect(nodeMap(d2, link).get("viewTitle")).toBeUndefined();
    cleanup();

    let holding = false, openRead!: () => void, reads = 0;
    const gate = new Promise<void>((r) => { openRead = r; });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url === `/api/items/${FIXTURES.image.id}` ? (reads++, holding && (await gate), Response.json({ item: FIXTURES.image })) : Response.json({ error: "not found" }, { status: 404 }))));
    const d3 = createCanvasDoc(), frame = createFrame(d3, { makeType: "ad", presetId: "ad-square", x: 320, y: 0 }, LOCAL);
    const card = ops.placeItem(d3, { itemId: FIXTURES.image.id, itemKind: "image", x: -750, y: 0, cache: { title: "move me", width: 200, height: 200 } }, LOCAL);
    const h3 = renderHost(d3, { initialViewport: { x: 500, y: 400, zoom: 0.5 } }).host;
    dragNode(`canvas-node-${card}`, [125, 400], [660, 400], { pointerId: 1, altKey: true });
    await waitFor(() => expect(frameChildren(d3, frame)).toHaveLength(1));
    await act(async () => {});
    holding = true; const beforeReads = reads; undoKey(h3);
    await waitFor(() => expect(reads).toBeGreaterThan(beforeReads));
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame")); fireEvent.click(screen.getByTestId("canvas-tool-add-note"));
    await act(async () => openRead()); await act(async () => {});
    expect([listCards(d3).length, frameChildren(d3, frame).length, screen.getByTestId("canvas-error").textContent]).toEqual([1, 1, expect.stringMatching(/Undo/)]);
    undoKey(h3); expect(listCards(d3)).toHaveLength(0);
    holding = false; undoKey(h3);
    await waitFor(() => expect(frameChildren(d3, frame)).toHaveLength(0));
  });

  it("keeps embedded palette on detach, rejects missing/empty/stale parts, and guards concurrent detach undo", async () => {
    let current: StashItem | null = withPalette("#0A1224");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.startsWith(`/api/items/${kit.id}`) && current ? Response.json({ item: current }) : new Response("{}", { status: 404 }))));
    const doc = createCanvasDoc(), parent = ops.placeItem(doc, { itemId: kit.id, itemKind: "design-kit", x: 0, y: 0, width: 320, height: 240, parts: ["palette"], cache: { title: kit.title } }, LOCAL);
    const [part] = ops.explode(doc, parent, LOCAL);
    const { client } = renderHost(doc);
    await waitFor(() => expect(screen.getByTestId(`canvas-node-${part}`).textContent).toContain("#0A1224"));
    fireEvent.keyDown(screen.getByTestId(`canvas-node-${part}`), { key: "Enter" }); fireEvent.click(moreTool("canvas-tool-detach"));
    await waitFor(() => expect(ops.listItemNodes(doc).find((n) => n.detachedFrom)).toBeTruthy());
    const copy = ops.listItemNodes(doc).find((n) => n.detachedFrom)!;
    expect(copy.embedded).toEqual({ palette: [{ name: "Ink", hex: "#0A1224", role: "text", usage: null }] });

    for (const next of [withPalette("#FF00FF"), null]) {
      current = next; client.setQueryData(itemQueryKey(kit.id), next);
      expect(screen.getByTestId(`canvas-node-${copy.id}`).textContent).toContain("#0A1224");
    }
    let p2 = ""; act(() => { [p2] = ops.explode(doc, parent, LOCAL) as [string]; });
    fireEvent.keyDown(screen.getByTestId(`canvas-node-${p2}`), { key: "Enter" }); fireEvent.click(moreTool("canvas-tool-detach"));
    await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toMatch(/Detach: .*no longer in the library/));
    current = { ...withPalette("#111111"), canvas: { ...kit.canvas, parts: [] }, payload: { ...kit.payload, palette: [] } } as StashItem;
    fireEvent.click(moreTool("canvas-tool-detach"));
    await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toMatch(/^Detach: its palette is no longer in .*nothing was detached/));
    current = withPalette("#0A1224"); client.setQueryData(itemQueryKey(kit.id), current);
    const peerCopy = ops.detach(doc, p2, "server");
    doc.transact(() => (doc.getMap("artboards").get(peerCopy) as unknown as Map<string, unknown>).set("embedded", { palette: [{ hex: 42 }] }), "server");
    await waitFor(() => expect(screen.getByTestId(`canvas-node-${peerCopy}`).textContent).toContain("#0A1224"));
    cleanup();

    let answer: (() => void) | undefined, wait = false;
    const ink = withPalette("#111111");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (!url.startsWith(`/api/items/${kit.id}`) ? new Response("{}", { status: 404 }) : !wait || answer ? Response.json({ item: ink }) : new Promise<Response>((r) => { answer = () => r(Response.json({ item: ink })); }))));
    const d2 = createCanvasDoc(), src = ops.placeItem(d2, { itemId: kit.id, itemKind: "design-kit", parts: ["palette"], x: 0, y: 0 }, LOCAL), [pt] = ops.explode(d2, src, LOCAL);
    renderHost(d2);
    const el = await screen.findByTestId(`canvas-node-${pt}`);
    await waitFor(() => expect(el.textContent).toContain("#111111"));
    fireEvent.keyDown(el, { key: "Enter" }); wait = true; fireEvent.click(moreTool("canvas-tool-detach"));
    await waitFor(() => expect(answer).toBeTypeOf("function"));
    const peer = new Y.Doc(); Y.applyUpdate(peer, Y.encodeStateAsUpdate(d2));
    ops.detach(peer, pt!, "server", { palette: [{ name: "Ink", hex: "#111111", role: "text", usage: null }] }); ops.explode(peer, src, "server");
    act(() => pull(d2, peer)); answer!();
    await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toMatch(/^Detach: someone else changed this part meanwhile/));
    expect([ops.listItemNodes(d2).filter((n) => n.detachedFrom).length, d2.getMap("artboards").has(pt!)]).toEqual([1, true]);
    cleanup();

    // Concurrent detach undo refused cleanly, subsequent Undo/Redo reaches preceding note.
    stubFetch({ [kit.id]: withPalette("#0A1224") });
    const d3 = createCanvasDoc(); d3.clientID = 10;
    const p3 = ops.placeItem(d3, { itemId: kit.id, itemKind: "design-kit", x: 0, y: 0, width: 320, height: 240, parts: ["palette"], cache: { title: kit.title } }, LOCAL);
    const [part3] = ops.explode(d3, p3, LOCAL), peer3 = new Y.Doc(); peer3.clientID = 20; pull(peer3, d3);
    const { host } = renderHost(d3);
    await waitFor(() => expect(screen.getByTestId(`canvas-node-${part3}`).textContent).toContain("#0A1224"));
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame")); fireEvent.click(screen.getByRole("menuitem", { name: "Add note card" }));
    fireEvent.keyDown(screen.getByTestId(`canvas-node-${part3}`), { key: "Enter" }); fireEvent.click(moreTool("canvas-tool-detach"));
    await waitFor(() => expect(partsOf(d3, p3)).toHaveLength(0));
    ops.detach(peer3, part3!, LOCAL, { palette: [{ name: "Peer", hex: "#222222", role: null, usage: null }] });
    pull(d3, peer3); pull(peer3, d3);
    undoKey(host);
    await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toMatch(/^Undo: someone else detached this part/));
    undoKey(host); expect(screen.queryAllByRole("group", { name: "Note" })).toHaveLength(0);
    fireEvent.keyDown(host, { key: "z", metaKey: true, shiftKey: true });
    expect(screen.getByRole("group", { name: "Note" })).toBeTruthy();
  });
});
