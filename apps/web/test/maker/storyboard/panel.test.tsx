import { createCanvasDoc, frameChildren, getFrame, LOCAL, makeFrames, setShot, type LayerSourceItem } from "@stash/doc";
import type { ChatMessage } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { TurnView } from "@/agent-ui/ChatPanel";
import { turnsFromMessages } from "@/agent-ui/thread";
import { CanvasHost } from "@/canvas/CanvasHost";
import { PanelAnswer } from "@/genui/host";
import { ringMotion, statusMotion } from "@/genui/lib/storyboard/library";
import { storyboardProgram } from "@/genui/lib/storyboard/source";
import { Panel } from "@/maker/panels/storyboard";
import { addPick, clearPicks } from "@/maker/picks";
import { beatSheetFromMessage, beatSheetMessage, userMessageLine } from "@/maker/storyboard/beat-sheet-message";
import { addShot, readShots, setShotStill, STILL_SLOT } from "@/maker/storyboard/model";
import { StoryboardLivePanel, StoryboardPanelHost } from "@/maker/storyboard/PanelHost";
import { boardView, useBoard } from "@/maker/storyboard/store";
import { Strip } from "@/maker/storyboard/Strip";
import { makeBoard, peerDoc } from "./helpers";

vi.mock("@/agent-ui/CanvasAgentLayer", () => ({ CanvasAgentLayer: () => null }));

const CANVAS = "c_sbp", MAKE = "m_" + "6".repeat(32);
const PHOTO: LayerSourceItem = { id: "it_photo", kind: "image", title: "Dusk street", payload: { media: { root: "store", path: "p/photo.png" }, width: 1600, height: 900 } };
const PHOTO2: LayerSourceItem = { id: "it_photo2", kind: "image", title: "Neon sign", payload: { media: { root: "store", path: "p/photo2.png" }, width: 1600, height: 900 } };
const NOTE = { id: "it_note", kind: "note", title: "Script note", payload: { text: "Ride" } } as unknown as LayerSourceItem;
const board = (n = 3, make = MAKE, dur?: number) => makeBoard(n, make, { step: 2400, beats: true, dur });
const btn = (id: string) => screen.getByTestId(id) as HTMLButtonElement;
const status = () => screen.getByTestId("sbp-status").textContent;
const serveItems = (gate?: Promise<void>) => {
  const map = new Map([PHOTO, PHOTO2, NOTE].map((i) => [`/api/items/${i.id}`, i]));
  vi.stubGlobal("fetch", vi.fn(async (u: string) => { await gate; const it = map.get(u); return it ? Response.json({ item: it }) : new Response(null, { status: 404 }); }));
};
async function mount(source: string, opts: { doc?: ReturnType<typeof createCanvasDoc> | null; answer?: (t: string) => void; locked?: boolean; focusNodes?: (ids: readonly string[]) => void } = {}) {
  const el = <StoryboardPanelHost doc={opts.doc === undefined ? null : opts.doc} canvasId={CANVAS} source={source} program={storyboardProgram(source)!} focusNodes={opts.focusNodes} locked={opts.locked} />;
  render(opts.answer ? <PanelAnswer.Provider value={opts.answer}>{el}</PanelAnswer.Provider> : el);
  await waitFor(() => expect(screen.getByTestId("genui-made-by")).toBeTruthy(), { timeout: 5000 });
}

beforeAll(() => { Element.prototype.scrollTo ??= function () {}; });
afterEach(() => { cleanup(); clearPicks(CANVAS); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("StoryboardPanelHost & generated panels", () => {
  it("handles StoryboardStrip actions, lock/missing states, BeatSheet messaging, and CoverageFlags", async () => {
    const { doc, ids } = board();
    await mount(`root = StoryboardStrip("Night ride", ${JSON.stringify(ids)})`, { doc });
    expect(screen.getByTestId("sbp-chip").textContent).toMatch(/^3 shots · /);
    fireEvent.click(btn("sbp-add")); await waitFor(() => expect(readShots(doc, MAKE)).toHaveLength(4));
    fireEvent.click(btn("sbp-duplicate")); await waitFor(() => expect(readShots(doc, MAKE)).toHaveLength(5));
    expect(btn("sbp-add").className).toContain("min-h-11");
    cleanup();

    await mount(`root = StoryboardStrip("Night ride", ${JSON.stringify(ids)})`, { doc, locked: true });
    fireEvent.click(btn("sbp-add")); await waitFor(() => expect(status()).toBe("This panel is locked. Unlock it first."));
    cleanup();
    await mount('root = StoryboardStrip("Night ride", ["f_gone"])', { doc });
    expect(screen.getByTestId("sbp-away").textContent).toContain("not on this canvas");
    cleanup();
    await mount(`root = StoryboardStrip("Night ride", ${JSON.stringify(ids)})`, { doc: null });
    expect(screen.getByTestId("sbp-away").textContent).toContain("Open the canvas");
    cleanup();

    const answer = vi.fn(), beatSrc = 'root = BeatSheet("Night ride", "sb-wide", [{"caption":"Street at dusk","shotType":"wide","durationS":3}])';
    await mount(beatSrc, { answer });
    fireEvent.click(btn("sbp-create"));
    expect(answer).toHaveBeenCalledWith(beatSheetMessage({ title: "Night ride", presetId: "sb-wide", shots: [{ caption: "Street at dusk", shotType: "wide", durationS: 3 }] }));
    cleanup();

    render(<StoryboardLivePanel doc={createCanvasDoc()} canvasId={CANVAS} panel={{ id: "lp_1", type: "live-panel", source: beatSrc, locked: false } as never} />);
    await waitFor(() => expect(screen.getByTestId("sbp-create")).toBeTruthy(), { timeout: 5000 });
    expect([btn("sbp-create").disabled, screen.getByTestId("sbp-create-why").textContent]).toEqual([true, "Open chat to make these shots."]);
    cleanup();

    const focusNodes = vi.fn(), b2 = board();
    await mount(`root = CoverageFlags("Night ride", ${JSON.stringify(b2.ids)})`, { doc: b2.doc, focusNodes });
    expect(screen.getByTestId("sbp-chip").textContent).toBe("2 flags");
    fireEvent.click(screen.getAllByTestId(/^sbp-flag-jump-/)[0]!.querySelector("[data-testid=sbp-flag-show]")!);
    expect(focusNodes).toHaveBeenCalledWith([b2.ids[2]]);
    setShot(b2.doc, b2.ids[1]!, { shotType: "close" }, LOCAL);
    await waitFor(() => expect(screen.getByTestId("sbp-covered")).toBeTruthy());
    expect([statusMotion(false).initial, statusMotion(true).initial, ringMotion(true).initial]).toEqual([{ opacity: 0, y: 4 }, { opacity: 0 }, { opacity: 0 }]);
  });

  it("handles ShotStillPicker loading, empty, unusable, current still, and apply states", async () => {
    const { doc, ids } = board(2);
    await mount(`root = ShotStillPicker("Shot 1", ${JSON.stringify(ids[0])})`, { doc });
    expect(screen.getByTestId("sbp-no-picks").textContent).toMatch(/^No images selected\./);
    expect(btn("sbp-set-still").disabled).toBe(true);
    cleanup();

    let open!: () => void;
    serveItems(new Promise<void>((r) => (open = r)));
    addPick(CANVAS, { itemId: PHOTO.id, role: "background" });
    await mount(`root = ShotStillPicker("Shot 1", ${JSON.stringify(ids[0])})`, { doc });
    expect(screen.getByTestId("sbp-picks-loading").textContent).toContain("Loading your picks…");
    open(); await screen.findByTestId("sbp-pick");
    cleanup();

    serveItems(); addPick(CANVAS, { itemId: NOTE.id, role: "background" });
    await mount(`root = ShotStillPicker("Shot 1", ${JSON.stringify(ids[0])})`, { doc });
    await waitFor(() => expect(screen.getAllByTestId("sbp-pick")).toHaveLength(2));
    expect([screen.getByTestId("sbp-pick-why").textContent!.length > 0, screen.getByTestId("sbp-set-still-why").textContent]).toEqual([true, "Choose an image first."]);
    fireEvent.click(screen.getAllByTestId("sbp-pick")[0]!); fireEvent.click(btn("sbp-set-still"));
    await waitFor(() => expect(status()).toBe("Still set on shot 1"));
    expect(frameChildren(doc, ids[0]!).filter((n) => n.name === STILL_SLOT)).toHaveLength(1);
    cleanup();

    clearPicks(CANVAS);
    const b2 = board(2);
    setShotStill(b2.doc, MAKE, b2.ids[0]!, PHOTO, null, LOCAL);
    serveItems(); addPick(CANVAS, { itemId: PHOTO.id, role: "background" }); addPick(CANVAS, { itemId: PHOTO2.id, role: "background" });
    await mount(`root = ShotStillPicker("Shot 1", ${JSON.stringify(b2.ids[0])})`, { doc: b2.doc });
    await waitFor(() => expect(screen.getByTestId("sbp-pick-current")).toBeTruthy());
    expect(screen.getByTestId("sbp-current-still").textContent).toBe("Current still: Dusk street. Choose another to replace it.");
    const [cur, other] = screen.getAllByTestId("sbp-pick") as HTMLButtonElement[];
    expect([cur!.disabled, other!.disabled]).toEqual([true, false]);
  });

  it("renders beat-sheet chat bubbles cleanly without JSON, and opens latest animatic link on reopen", async () => {
    const input = { title: "Night ride", presetId: "sb-wide" as const, shots: [1, 2, 3, 4].map((n) => ({ caption: `Beat ${n} </beat-sheet-input>`, shotType: "wide" as const, shotCamera: "push-in" as const })) };
    const text = beatSheetMessage(input), msg: ChatMessage = { id: "u1", conversationId: "c1", role: "user", text, events: [], context: null, createdAt: "2026-12-08T00:00:00Z" };
    for (const turn of [{ id: "u0", role: "user" as const, text, context: null }, turnsFromMessages([msg])[0]!]) {
      render(<TurnView turn={turn} />);
      expect(screen.getByTestId("agent-turn-user").textContent).toBe("Make storyboard: Night ride, 4 shots");
      cleanup();
    }
    expect(beatSheetFromMessage(text)).toEqual(input);
    expect(userMessageLine(`please <beat-sheet-input>${JSON.stringify(input)}</beat-sheet-input>`)).toContain("please");
    expect(userMessageLine(beatSheetMessage({ ...input, shots: input.shots.slice(0, 1) }))).toBe("Make storyboard: Night ride, 1 shot");

    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const { doc, ids } = board(), frame = getFrame(doc, ids[0]!)!, path = `makes/${MAKE}/animatic/animatic-latest.mp4`;
    const make = { id: MAKE, canvasId: CANVAS, frameId: frame.id, makeType: "storyboard", title: frame.name, rev: 1, spec: null, madeFrom: [], status: "draft", itemId: null, createdAt: "t", updatedAt: "t" };
    let outputs: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ make: { ...make, outputs } })));
    const panel = <Panel canvasId={CANVAS} doc={doc} frame={frame} selectedNodeIds={[frame.id]} />;
    render(panel).unmount();
    outputs = [{ kind: "mp4", media: { root: "store", path }, width: 640, height: 360, bytes: 10, rev: 1, createdAt: "t" }];
    render(panel);
    expect((await screen.findByRole("link", { name: "Open animatic" })).getAttribute("href")).toBe(`/media/store/${path}`);
  });
});

describe("Strip drag", () => {
  it("moves the dragged thumbnail in the DOM, reorders on release and keeps the thumbnail an option", async () => {
    vi.stubGlobal("PointerEvent", class extends MouseEvent { pointerId: number; pointerType: string; constructor(t: string, i: PointerEventInit = {}) { super(t, i); this.pointerId = i.pointerId ?? 1; this.pointerType = i.pointerType ?? "mouse"; } });
    const { doc, ids } = board(3), onReorder = vi.fn(), onSelect = vi.fn(), had = Object.hasOwn(Element.prototype, "setPointerCapture");
    if (!had) Element.prototype.setPointerCapture = () => {};
    render(<Strip shots={readShots(doc, MAKE)} kids={new Map()} current={ids[0]!} playingId={ids[1]} onSelect={onSelect} onReorder={onReorder} />);
    const thumb = screen.getByRole("option", { name: /^Shot 1 of 3: / });
    expect([thumb.tagName, thumb.getAttribute("aria-selected"), thumb.dataset.shotId, thumb.style.touchAction]).toEqual(["BUTTON", "true", ids[0], "none"]);
    expect(within(screen.getByRole("option", { name: /^Shot 2 of 3: / })).getByTestId("sb-thumb-playing").textContent).toBe("Playing");
    const list = screen.getByRole("listbox", { name: "Shots" });
    list.getBoundingClientRect = () => new DOMRect(0, 0, 400, 80);
    fireEvent.pointerDown(thumb, { button: 0, clientX: 10, pointerId: 1 });
    fireEvent.pointerMove(list, { clientX: 130, pointerId: 1 });
    expect(thumb.dataset.dragging).toBe("true");
    await waitFor(() => { expect(thumb.style.transform).toContain("translateX(120px)"); expect(thumb.style.transform).toContain("scale(1.06)"); expect(thumb.style.boxShadow).toContain("24px"); });
    fireEvent.pointerUp(list, { clientX: 130, pointerId: 1 });
    expect(onReorder).toHaveBeenCalledWith([ids[1], ids[0], ids[2]]);
    expect(onSelect).toHaveBeenCalledWith(ids[0]);
    if (!had) delete (Element.prototype as Partial<Element>).setPointerCapture;
  });
});

describe("storyboard panel playback, unmount ring clear, and useBoard reconcile", () => {
  it("keeps one edited shot across picks/reorders/playback, clears playing ring on unmount, and reconciles shown boards", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    const qc = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const { doc, ids } = board(3, "m_" + "9".repeat(32), 0.5);
    render(<QueryClientProvider client={qc()}><CanvasHost canvasId="test" doc={doc} viewportSize={{ width: 1440, height: 900 }} initialViewport={{ x: 720, y: 450, zoom: 0.05 }} /></QueryClientProvider>);
    const title = () => screen.getByTestId("maker-inspector-shot").textContent;
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${ids[2]}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    await waitFor(() => expect(screen.getByTestId("sb-thumb-3")).toBeTruthy());
    expect(title()).toBe("Shot 3 of 3");
    fireEvent.keyDown(screen.getByTestId("sb-thumb-3"), { key: "ArrowLeft" });
    await waitFor(() => expect(title()).toBe("Shot 2 of 3"));
    fireEvent.keyDown(screen.getByTestId("sb-thumb-2"), { key: "ArrowLeft", altKey: true });
    await waitFor(() => expect(title()).toBe("Shot 1 of 3"));

    fireEvent.click(screen.getByTestId("sb-play"));
    await waitFor(() => expect(screen.getByTestId("sb-clock").textContent ?? "").toMatch(/^Playing shot 2 · /), { timeout: 3000 });
    expect([title(), within(screen.getByTestId("sb-thumb-2")).getByTestId("sb-thumb-playing").textContent]).toEqual(["Shot 1 of 3", "Playing"]);
    expect(screen.getByTestId("sb-play-ring")).toBeTruthy();
    fireEvent.click(screen.getByTestId("sb-play"));
    await waitFor(() => expect(screen.queryByTestId("sb-play-ring")).toBeNull());
    cleanup();

    const make2 = "m_" + "7".repeat(32), b2 = board(2, make2, 2);
    const r = render(<QueryClientProvider client={qc()}><Panel canvasId="c-sb" doc={b2.doc} frame={getFrame(b2.doc, b2.ids[0]!)!} selectedNodeIds={[b2.ids[0]!]} /></QueryClientProvider>);
    fireEvent.click(await screen.findByTestId("sb-play"));
    await waitFor(() => expect(boardView(make2).playingId).not.toBeNull());
    r.unmount();
    expect(boardView(make2)).toMatchObject({ playing: false, playingId: null });

    const b3 = board(3);
    const a = peerDoc(b3.doc, 11), b = peerDoc(b3.doc, 22);
    addShot(a, MAKE, b3.ids[0]!, "blank"); addShot(b, MAKE, b3.ids[0]!, "blank");
    const hook = renderHook(() => useBoard(a, MAKE));
    await act(async () => { Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a))); await Promise.resolve(); });
    expect(makeFrames(a, MAKE).map((f) => f.page)).toEqual([0, 1, 2, 3, 4]);
    hook.unmount();

    const a2 = peerDoc(b3.doc, 11), b2p = peerDoc(b3.doc, 22);
    addShot(a2, MAKE, b3.ids[0]!, "blank"); addShot(b2p, MAKE, b3.ids[0]!, "blank");
    renderHook(() => useBoard(a2, MAKE)).unmount();
    Y.applyUpdate(a2, Y.encodeStateAsUpdate(b2p, Y.encodeStateVector(a2)));
    await Promise.resolve();
    expect(makeFrames(a2, MAKE).map((f) => f.page)).toEqual([0, 1, 1, 2, 3]);
  });
});
