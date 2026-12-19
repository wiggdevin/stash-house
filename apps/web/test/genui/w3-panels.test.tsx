import { addText, createCanvasDoc, createFrame, createUndoManager, frameChildren, getFrame, getLivePanel, joinMake, LOCAL, pinLivePanel, setFrameMake, setLink, type LayerSourceItem } from "@stash/doc";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GeneratedBlock } from "@/genui/GeneratedBlock";
import { namedFramePin, pinGeneratedPanel, PINNED_HEIGHT, registerPinHost } from "@/genui/canvas/pin";
import { PanelAnswer } from "@/genui/host";
import { panelProgram } from "@/genui/lib/chat/source";
import { NumberField } from "@/genui/lib/motion/parts";
import { storyboardProgram } from "@/genui/lib/storyboard/source";
import { addPick, clearPicks } from "@/maker/picks";
import { setShotStill } from "@/maker/storyboard/model";
import { StoryboardPanelHost } from "@/maker/storyboard/PanelHost";
import { inCanvas, mountLivePanel, stubNotFoundFetch } from "./helpers";

const MAKE = "m_" + "a".repeat(32), SB = "m_" + "b".repeat(32);
const flowSrc = (ids: string[]) => `root = FlowMap("Checkout", ${JSON.stringify(ids)})`;
const motionSrc = (id: string) => `root = MotionAudition(${JSON.stringify(id)})`;
const stripSrc = (ids: string[]) => `root = StoryboardStrip("Teaser", ${JSON.stringify(ids)})`;

function canvas() {
  const doc = createCanvasDoc();
  const s1 = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: 0, y: 0, name: "Home" }, LOCAL);
  const s2 = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: 600, y: 0, name: "Detail" }, LOCAL);
  setFrameMake(doc, s1, MAKE, LOCAL); joinMake(doc, s2, MAKE, 1, LOCAL);
  const mo = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 3000, name: "Launch teaser" }, LOCAL);
  const title = addText(doc, { frameId: mo, text: "Hello", width: 400, height: 80 }, LOCAL);
  const ad = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 3000, y: 0, name: "Spring ad" }, LOCAL);
  return { doc, s1, s2, mo, title, ad };
}

beforeEach(() => {
  stubNotFoundFetch();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo ??= function scrollTo() {};
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("W3 panels: FlowMap, MotionAudition & Storyboard", () => {
  it("gate admits finished app, motion & storyboard sources only and pins named frames", () => {
    expect(panelProgram({ libraryId: "app", version: 1, source: flowSrc(["a", "b"]) }, false)).toEqual({ library: "app", program: 'root = FlowMap("Checkout", ["a","b"])' });
    expect(panelProgram({ libraryId: "motion", version: 1, source: motionSrc("f1") }, false)).toEqual({ library: "motion", program: 'root = MotionAudition("f1")' });
    expect(panelProgram({ libraryId: "storyboard", version: 1, source: stripSrc(["f1", "f2"]) }, false)?.library).toBe("storyboard");
    for (const [lib, ver, src, live] of [
      ["app", 1, flowSrc(["a"]), true], ["motion", 1, motionSrc("f1"), true], ["storyboard", 1, stripSrc(["f1"]), true],
      ["app", 2, flowSrc(["a"]), false], ["app", 1, flowSrc(["a", "a"]), false], ["app", 1, flowSrc([]), false],
      ["chat", 1, motionSrc("f1"), false], ["motion", 1, 'root = MotionAudition("f1"); x = 1', false],
      ["storyboard", 1, stripSrc([]), false], ["storyboard", 2, stripSrc(["f1"]), false],
    ] as [string, number, string, boolean][]) expect(panelProgram({ libraryId: lib, version: ver, source: src }, live)).toBeNull();
    expect(PINNED_HEIGHT.FlowMap).toBeGreaterThan(0); expect(PINNED_HEIGHT.MotionAudition).toBeGreaterThan(0);

    const { doc, s1, s2, mo, ad } = canvas();
    expect(namedFramePin(doc, { libraryId: "app", version: 1, source: flowSrc([s1, s2]) })).toEqual({ source: flowSrc([s1, s2]), targetIds: [s1, s2], name: "Checkout" });
    expect(namedFramePin(doc, { libraryId: "app", version: 1, source: flowSrc([s1, ad]) })).toEqual({ error: "Screen 2 of this flow is not on this canvas." });
    expect(namedFramePin(doc, { libraryId: "motion", version: 1, source: motionSrc(mo) })).toMatchObject({ targetIds: [mo], name: "Motion presets · Launch teaser" });
    expect(namedFramePin(doc, { libraryId: "motion", version: 1, source: motionSrc(ad) })).toEqual({ error: "Its motion frame is not on this canvas." });
    expect(namedFramePin(doc, { libraryId: "chat", version: 1, source: 'root = Palette("A", ["#000000"])' })).toBeNull();

    const off = registerPinHost({ doc, frameId: () => ad, viewCentre: () => ({ x: 0, y: 0 }), select: () => {}, nodeEl: () => null, reveal: () => {} });
    try {
      const r = pinGeneratedPanel({ libraryId: "motion", version: 1, source: motionSrc(mo) });
      expect(r.ok).toBe(true);
      expect(getLivePanel(doc, (r as { id: string }).id)).toMatchObject({ targetIds: [mo], name: "Motion presets · Launch teaser", height: PINNED_HEIGHT.MotionAudition });
      expect(pinGeneratedPanel({ libraryId: "motion", version: 1, source: motionSrc(ad) })).toMatchObject({ ok: false, message: "Its motion frame is not on this canvas." });
    } finally { off(); }
  });

  it("FlowMap renders links, wrapping titles, read-only vs focus, no-make state & pinned focus", async () => {
    const doc = createCanvasDoc();
    const ids = ["Home", "Detail", "Order confirmed and paid"].map((name, i) => {
      const id = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: i * 600, y: 0, name }, LOCAL);
      if (i === 0) setFrameMake(doc, id, MAKE, LOCAL); else joinMake(doc, id, MAKE, i, LOCAL);
      return id;
    });
    const [s1, s2, s3] = ids as [string, string, string];
    const link = (from: string, to: string, text: string) => setLink(doc, addText(doc, { frameId: from, text, width: 200, height: 40 }, LOCAL), to, LOCAL);
    link(s1, s2, "Open"); link(s1, s3, "Buy now"); link(s2, s3, "Buy");

    const focusNodes = vi.fn();
    inCanvas(doc, <GeneratedBlock libraryId="app" version={1} source={flowSrc(ids)} />, { focusNodes });
    const tiles = await screen.findAllByTestId("app-flow-tile");
    expect(screen.getByTestId("app-flow-summary").textContent).toBe("Flow · 3 screens · 3 links");
    expect(within(tiles[0]!).getByTestId("app-flow-to").textContent).toBe("→ 2 links to 2 Detail, 3 Order confirmed and paid");
    expect(within(tiles[1]!).getByTestId("app-flow-to").textContent).toBe("→ 1 link to 3 Order confirmed and paid");
    expect(within(tiles[2]!).queryByTestId("app-flow-to")).toBeNull();
    expect(within(tiles[2]!).getByText("Order confirmed and paid").className).not.toContain("truncate");
    expect(document.body.textContent).not.toContain(s1);
    fireEvent.click(tiles[1]!); expect(focusNodes).toHaveBeenCalledWith([s2]);
    cleanup();

    inCanvas(doc, <GeneratedBlock libraryId="app" version={1} source={flowSrc(ids)} />);
    await screen.findAllByTestId("app-flow-tile");
    expect(screen.getByTestId("app-flow-summary").textContent).toContain("Read only");
    cleanup();

    inCanvas(null, <GeneratedBlock libraryId="app" version={1} source={flowSrc(["a", "b", "c"])} />);
    expect((await screen.findByTestId("app-flow-panel")).textContent).toContain("3 screens");
    cleanup();

    const doc2 = createCanvasDoc(), lone = createFrame(doc2, { makeType: "app-screen", presetId: "app-iphone", x: 0, y: 0, name: "Home" }, LOCAL);
    inCanvas(doc2, <GeneratedBlock libraryId="app" version={1} source={flowSrc([lone])} />, { focusNodes: () => {} });
    expect((await screen.findByTestId("app-flow-panel")).textContent).not.toContain("no longer on this canvas");
    act(() => setFrameMake(doc2, lone, "m_" + "c".repeat(32), LOCAL));
    expect(await screen.findAllByTestId("app-flow-tile")).toHaveLength(1);
    cleanup();

    const pid = pinLivePanel(doc, { libraryId: "app", version: 1, source: flowSrc([s1, s2]), targetIds: [s1, s2], x: 0, y: 900, name: "Checkout" }, LOCAL);
    const focus2 = vi.fn();
    mountLivePanel(doc, getLivePanel(doc, pid)!, { focusNodes: focus2 });
    fireEvent.click((await screen.findAllByTestId("app-flow-tile"))[1]!);
    expect(focus2).toHaveBeenCalledWith([s2]);
  });

  it("MotionAudition previews in chat, applies/undoes when pinned, handles deleted frame & NumberField", async () => {
    inCanvas(null, <GeneratedBlock libraryId="motion" version={1} source={motionSrc("f1")} />);
    expect((await screen.findByTestId("motion-audition-panel")).textContent).toContain("Open this motion frame to preview Fade up");
    cleanup();

    const answer = vi.fn();
    render(<PanelAnswer.Provider value={answer}><GeneratedBlock libraryId="motion" version={1} source="root = MotionAudition(42)" /></PanelAnswer.Provider>);
    fireEvent.click(screen.getByRole("button", { name: "Rebuild" }));
    expect(answer).toHaveBeenCalledWith("Audition motion presets again");
    cleanup();

    const { doc, mo, title } = canvas(), before = JSON.stringify(frameChildren(doc, mo));
    inCanvas(doc, <GeneratedBlock libraryId="motion" version={1} source={motionSrc(mo)} />);
    const tile = await screen.findByTestId("motion-preset-fade-up");
    expect(tile.textContent).toContain("Hello"); expect(tile.tagName).not.toBe("BUTTON");
    expect(screen.getAllByTestId(/^motion-preset-/)).toHaveLength(3);
    expect(JSON.stringify(frameChildren(doc, mo))).toBe(before);
    cleanup();

    const pid = pinLivePanel(doc, { libraryId: "motion", version: 1, source: motionSrc(mo), targetIds: [mo], x: 900, y: 3000, name: "Motion" }, LOCAL);
    const undo = createUndoManager(doc);
    mountLivePanel(doc, getLivePanel(doc, pid)!);
    fireEvent.click(await screen.findByTestId("motion-preset-fade-up"));
    expect(frameChildren(doc, mo).find((n) => n.id === title)?.anim?.length).toBeGreaterThan(0);
    expect(getLivePanel(doc, pid)!.state.chosenPreset).toBe("fade-up");
    act(() => void undo.undo());
    expect(frameChildren(doc, mo).find((n) => n.id === title)?.anim ?? null).toBeNull();
    expect(getLivePanel(doc, pid)!.state.chosenPreset).toBeUndefined();
    cleanup();

    const goneId = pinLivePanel(doc, { libraryId: "motion", version: 1, source: motionSrc("gone"), targetIds: ["gone"], x: 0, y: 0, name: "M" }, LOCAL);
    mountLivePanel(doc, getLivePanel(doc, goneId)!);
    expect((await screen.findByTestId("motion-audition-status")).textContent).toBe("Its motion frame was deleted");
    cleanup();

    const onCommit = vi.fn();
    render(<NumberField label="Start" value={1.5} onCommit={onCommit} testId="nf" />);
    const inp = screen.getByTestId("nf") as HTMLInputElement;
    fireEvent.change(inp, { target: { value: "" } }); fireEvent.blur(inp);
    expect(onCommit).not.toHaveBeenCalled(); expect(inp.value).toBe("1.5");
    fireEvent.change(inp, { target: { value: "20" } }); fireEvent.blur(inp);
    expect(onCommit).toHaveBeenCalledWith(20); expect(inp.value).toBe("1.5");
  });

  it("Storyboard strip pins under shots and ShotStillPicker clears chosen pick after Set as still", async () => {
    const doc = createCanvasDoc();
    const a = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0, name: "Shot 1" }, LOCAL);
    const b = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 2100, y: 0, name: "Shot 2" }, LOCAL);
    setFrameMake(doc, a, SB, LOCAL); joinMake(doc, b, SB, 1, LOCAL);
    const ad = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 3000, name: "Spring ad" }, LOCAL);

    inCanvas(doc, <GeneratedBlock libraryId="storyboard" version={1} source={stripSrc([a, b])} />, { frameId: ad, canvasId: "c1" });
    expect(await screen.findByTestId("sbp-strip")).toBeTruthy();
    const off = registerPinHost({ doc, frameId: () => ad, viewCentre: () => ({ x: 0, y: 0 }), select: () => {}, nodeEl: () => null, reveal: () => {} });
    try {
      const r = pinGeneratedPanel({ libraryId: "storyboard", version: 1, source: stripSrc([a, b]) });
      expect(r.ok ? "ok" : r.message).toBe("ok");
      const p = getLivePanel(doc, (r as { id: string }).id)!;
      expect(p.targetIds).toEqual([a, b]); expect(p.top).toBeGreaterThan(getFrame(doc, a)!.top);
      expect(pinGeneratedPanel({ libraryId: "storyboard", version: 1, source: stripSrc([ad]) })).toMatchObject({ ok: false, message: "Shot 1 of this panel is not on this canvas." });
      cleanup();
      mountLivePanel(doc, p, { canvasId: "c1" });
      expect(await screen.findByTestId("sbp-strip")).toBeTruthy();
    } finally { off(); }
    cleanup();

    const CANVAS = "c_audit3_still";
    const mkPhoto = (id: string, title: string, path: string): LayerSourceItem => ({ id, kind: "image", title, payload: { media: { root: "store", path }, width: 1600, height: 900 } });
    const PHOTO = mkPhoto("it_a3_photo", "Dusk street", "p/photo.png"), PHOTO2 = mkPhoto("it_a3_photo2", "Neon sign", "p/photo2.png");
    const byUrl = new Map([PHOTO, PHOTO2].map((i) => [`/api/items/${i.id}`, i]));
    vi.stubGlobal("fetch", vi.fn(async (u: string) => {
      if (u === "/api/picks") return Response.json({ ok: true });
      return byUrl.has(u) ? Response.json({ item: byUrl.get(u) }) : new Response(null, { status: 404 });
    }));
    try {
      expect(setShotStill(doc, SB, a, PHOTO, null, LOCAL).ok).toBe(true);
      addPick(CANVAS, { itemId: PHOTO.id, role: "background" }); addPick(CANVAS, { itemId: PHOTO2.id, role: "background" });
      const src = `root = ShotStillPicker("Shot 1", ${JSON.stringify(a)})`;
      render(<StoryboardPanelHost doc={doc} canvasId={CANVAS} source={src} program={storyboardProgram(src)!} />);
      await waitFor(() => expect(screen.getAllByTestId("sbp-pick")).toHaveLength(2));
      fireEvent.click(screen.getAllByTestId("sbp-pick")[1]!);
      expect((screen.getByTestId("sbp-set-still") as HTMLButtonElement).disabled).toBe(false);
      act(() => { expect(setShotStill(doc, SB, a, PHOTO2, null, LOCAL).ok).toBe(true); });
      await waitFor(() => expect(screen.getAllByTestId("sbp-pick")[1]!.hasAttribute("disabled")).toBe(true));
      await waitFor(() => expect(screen.queryByTestId("sbp-pick-ring")).toBeNull());
      expect((screen.getByTestId("sbp-set-still") as HTMLButtonElement).disabled).toBe(true);
    } finally { clearPicks(CANVAS); }
  });
});
