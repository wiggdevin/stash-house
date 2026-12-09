/**
 * Integrator W3 c and j: FlowMap (app) and MotionAudition (motion) go through the one gate, render in a chat turn,
 * pin to the frames their source names (never the selection), and work pinned: a flow tile frames its screen, a
 * preset pick writes the steps and the chosen preset in one undo step.
 */
import { addText, createCanvasDoc, createFrame, createUndoManager, frameChildren, getFrame, getLivePanel, joinMake, LOCAL, pinLivePanel, setFrameMake } from "@stash/doc";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GeneratedBlock } from "@/genui/GeneratedBlock";
import { LivePanelNode } from "@/genui/canvas/LivePanelNode";
import { namedFramePin, pinGeneratedPanel, PINNED_HEIGHT, registerPinHost } from "@/genui/canvas/pin";
import { PanelCanvas } from "@/genui/host";
import { panelProgram } from "@/genui/lib/chat/source";

const MAKE = "m_" + "a".repeat(32);

function canvas() {
  const doc = createCanvasDoc();
  const s1 = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: 0, y: 0, name: "Home" }, LOCAL);
  const s2 = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: 600, y: 0, name: "Detail" }, LOCAL);
  setFrameMake(doc, s1, MAKE, LOCAL);
  joinMake(doc, s2, MAKE, 1, LOCAL);
  const mo = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 3000, name: "Launch teaser" }, LOCAL);
  const title = addText(doc, { frameId: mo, text: "Hello", width: 400, height: 80 }, LOCAL);
  const ad = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 3000, y: 0, name: "Spring ad" }, LOCAL);
  return { doc, s1, s2, mo, title, ad };
}
const flowSrc = (ids: string[]) => `root = FlowMap("Checkout", ${JSON.stringify(ids)})`;
const motionSrc = (id: string) => `root = MotionAudition(${JSON.stringify(id)})`;

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
  // jsdom has no ResizeObserver; the FlowMap row's edge fade uses one (browsers have it).
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  // jsdom has no scrollTo; the storyboard strip keeps the chosen shot in view with it.
  Element.prototype.scrollTo ??= function scrollTo() {};
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("gate", () => {
  it("admits FlowMap (app v1) and MotionAudition (motion v1), finished only, and rejects bad sources", () => {
    expect(panelProgram({ libraryId: "app", version: 1, source: flowSrc(["a", "b"]) }, false)).toEqual({ library: "app", program: 'root = FlowMap("Checkout", ["a","b"])' });
    expect(panelProgram({ libraryId: "motion", version: 1, source: motionSrc("f1") }, false)).toEqual({ library: "motion", program: 'root = MotionAudition("f1")' });
    expect(panelProgram({ libraryId: "app", version: 1, source: flowSrc(["a"]) }, true)).toBeNull();
    expect(panelProgram({ libraryId: "motion", version: 1, source: motionSrc("f1") }, true)).toBeNull();
    expect(panelProgram({ libraryId: "app", version: 2, source: flowSrc(["a"]) }, false)).toBeNull();
    expect(panelProgram({ libraryId: "app", version: 1, source: flowSrc(["a", "a"]) }, false)).toBeNull();
    expect(panelProgram({ libraryId: "app", version: 1, source: flowSrc([]) }, false)).toBeNull();
    expect(panelProgram({ libraryId: "chat", version: 1, source: motionSrc("f1") }, false)).toBeNull();
    expect(panelProgram({ libraryId: "motion", version: 1, source: 'root = MotionAudition("f1"); x = 1' }, false)).toBeNull();
    expect(PINNED_HEIGHT.FlowMap).toBeGreaterThan(0);
    expect(PINNED_HEIGHT.MotionAudition).toBeGreaterThan(0);
  });
});

function inCanvas(doc: Y.Doc | null, ui: React.ReactNode) {
  return render(<PanelCanvas.Provider value={{ doc, frameId: null, canvasId: "main" }}>{ui}</PanelCanvas.Provider>);
}

describe("chat block", () => {
  it("a flow map draws its screens from the open canvas, with no ids in text, and can be pinned", async () => {
    const { doc, s1, s2 } = canvas();
    inCanvas(doc, <GeneratedBlock libraryId="app" version={1} source={flowSrc([s1, s2])} />);
    expect((await screen.findByTestId("app-flow-panel")).textContent).toContain("Checkout");
    expect(screen.getAllByTestId("app-flow-tile")).toHaveLength(2);
    expect(document.body.textContent).not.toContain(s1);
    expect(screen.getByTestId("genui-pin-to-canvas")).toBeTruthy();
  });

  it("with no canvas the flow map says how many screens it names", async () => {
    inCanvas(null, <GeneratedBlock libraryId="app" version={1} source={flowSrc(["a", "b", "c"])} />);
    expect((await screen.findByTestId("app-flow-panel")).textContent).toContain("3 screens");
  });

  it("a motion audition lists its presets read only and can be pinned", async () => {
    inCanvas(null, <GeneratedBlock libraryId="motion" version={1} source={motionSrc("f1")} />);
    expect((await screen.findByTestId("motion-audition-panel")).textContent).toContain("Motion presets");
    expect(screen.queryByTestId("motion-preset-fade-up")).toBeNull();
    expect(screen.getByTestId("genui-pin-to-canvas")).toBeTruthy();
  });

  it("off canvas, a motion audition says where to preview its presets (3z BLOCK 4)", async () => {
    inCanvas(null, <GeneratedBlock libraryId="motion" version={1} source={motionSrc("f1")} />);
    expect((await screen.findByTestId("motion-audition-panel")).textContent).toContain("Open this motion frame to preview Fade up");
  });

  it("with its canvas open, a motion audition plays real previews of the frame, read only (3z BLOCK 4)", async () => {
    const { doc, mo } = canvas();
    const before = JSON.stringify(frameChildren(doc, mo));
    inCanvas(doc, <GeneratedBlock libraryId="motion" version={1} source={motionSrc(mo)} />);
    const tile = await screen.findByTestId("motion-preset-fade-up");
    // The real MiniPreview: the frame's own text layer, posed by the preset.
    expect(tile.textContent).toContain("Hello");
    expect((tile.querySelector("div[aria-hidden]") as HTMLElement).style.width).toBe("92px");
    expect(tile.tagName).not.toBe("BUTTON");
    expect(screen.getByTestId("motion-audition-target").textContent).toContain("Pin to canvas to apply a preset");
    expect(screen.getAllByTestId(/^motion-preset-/)).toHaveLength(3);
    expect(JSON.stringify(frameChildren(doc, mo))).toBe(before);
    expect(screen.getByTestId("genui-pin-to-canvas")).toBeTruthy();
  });

  it("an unreadable motion source asks to audition again, not for a palette", async () => {
    const answer = vi.fn();
    const { PanelAnswer } = await import("@/genui/host");
    render(
      <PanelAnswer.Provider value={answer}>
        <GeneratedBlock libraryId="motion" version={1} source={'root = MotionAudition(42)'} />
      </PanelAnswer.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Rebuild" }));
    expect(answer).toHaveBeenCalledWith("Audition motion presets again");
  });
});

describe("pin binds the named frames", () => {
  it("namedFramePin refuses a missing or wrong-type frame and names the pin without ids", () => {
    const { doc, s1, s2, mo, ad } = canvas();
    expect(namedFramePin(doc, { libraryId: "app", version: 1, source: flowSrc([s1, s2]) })).toEqual({ source: flowSrc([s1, s2]), targetIds: [s1, s2], name: "Checkout" });
    expect(namedFramePin(doc, { libraryId: "app", version: 1, source: flowSrc([s1, ad]) })).toEqual({ error: "Screen 2 of this flow is not on this canvas." });
    expect(namedFramePin(doc, { libraryId: "app", version: 1, source: flowSrc([s1, "gone"]) })).toEqual({ error: "Screen 2 of this flow is not on this canvas." });
    expect(namedFramePin(doc, { libraryId: "motion", version: 1, source: motionSrc(mo) })).toMatchObject({ targetIds: [mo], name: "Motion presets · Launch teaser" });
    expect(namedFramePin(doc, { libraryId: "motion", version: 1, source: motionSrc(ad) })).toEqual({ error: "Its motion frame is not on this canvas." });
    expect(namedFramePin(doc, { libraryId: "chat", version: 1, source: 'root = Palette("A", ["#000000"])' })).toBeNull();
  });

  it("pinGeneratedPanel binds the motion frame from the source while an ad frame is selected", () => {
    const { doc, mo, ad } = canvas();
    const off = registerPinHost({ doc, frameId: () => ad, viewCentre: () => ({ x: 0, y: 0 }), select: () => {}, nodeEl: () => null, reveal: () => {} });
    try {
      const r = pinGeneratedPanel({ libraryId: "motion", version: 1, source: motionSrc(mo) });
      expect(r.ok).toBe(true);
      const p = getLivePanel(doc, (r as { id: string }).id)!;
      expect(p.targetIds).toEqual([mo]);
      expect(p.name).toBe("Motion presets · Launch teaser");
      expect(p.height).toBe(PINNED_HEIGHT.MotionAudition);
      expect(pinGeneratedPanel({ libraryId: "motion", version: 1, source: motionSrc(ad) })).toMatchObject({ ok: false, message: "Its motion frame is not on this canvas." });
    } finally {
      off();
    }
  });
});

describe("pinned", () => {
  function mount(doc: Y.Doc, id: string, focusNodes?: (ids: readonly string[]) => void) {
    return render(<LivePanelNode doc={doc} panel={getLivePanel(doc, id)!} frames={new Map()} focusNodes={focusNodes} zoom={1} selected={false} handles onPointerDown={() => {}} onResizeDown={() => {}} />);
  }

  it("a pinned flow map's tile frames its screen", async () => {
    const { doc, s1, s2 } = canvas();
    const id = pinLivePanel(doc, { libraryId: "app", version: 1, source: flowSrc([s1, s2]), targetIds: [s1, s2], x: 0, y: 900, name: "Checkout" }, LOCAL);
    const focus = vi.fn();
    mount(doc, id, focus);
    const tiles = await screen.findAllByTestId("app-flow-tile");
    fireEvent.click(tiles[1]!);
    expect(focus).toHaveBeenCalledWith([s2]);
  });

  it("a pinned motion audition applies a preset to its frame and keeps the pick; one undo removes both", async () => {
    const { doc, mo, title } = canvas();
    const id = pinLivePanel(doc, { libraryId: "motion", version: 1, source: motionSrc(mo), targetIds: [mo], x: 900, y: 3000, name: "Motion" }, LOCAL);
    const undo = createUndoManager(doc);
    mount(doc, id);
    fireEvent.click(await screen.findByTestId("motion-preset-fade-up"));
    expect(frameChildren(doc, mo).find((n) => n.id === title)?.anim?.length).toBeGreaterThan(0);
    expect(getLivePanel(doc, id)!.state.chosenPreset).toBe("fade-up");
    expect(screen.getByTestId("motion-preset-fade-up").getAttribute("aria-pressed")).toBe("true");
    act(() => void undo.undo());
    expect(frameChildren(doc, mo).find((n) => n.id === title)?.anim ?? null).toBeNull();
    expect(getLivePanel(doc, id)!.state.chosenPreset).toBeUndefined();
  });

  it("a pinned motion audition whose frame is gone says so", async () => {
    const { doc, ad } = canvas();
    const id = pinLivePanel(doc, { libraryId: "motion", version: 1, source: motionSrc("gone"), targetIds: ["gone"], x: 0, y: 0, name: "Motion" }, LOCAL);
    mount(doc, id);
    expect((await screen.findByTestId("motion-audition-status")).textContent).toBe("Its motion frame was deleted");
    expect(getFrame(doc, ad)).toBeTruthy();
  });
});

describe("storyboard registration (h)", () => {
  const SB = "m_" + "b".repeat(32);
  function board() {
    const doc = createCanvasDoc();
    const a = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0, name: "Shot 1" }, LOCAL);
    const b = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 2100, y: 0, name: "Shot 2" }, LOCAL);
    setFrameMake(doc, a, SB, LOCAL);
    joinMake(doc, b, SB, 1, LOCAL);
    const ad = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 3000, name: "Spring ad" }, LOCAL);
    return { doc, a, b, ad };
  }
  const strip = (ids: string[]) => `root = StoryboardStrip("Teaser", ${JSON.stringify(ids)})`;

  it("the gate admits a finished storyboard panel only", () => {
    const p = { libraryId: "storyboard", version: 1, source: strip(["f1", "f2"]) };
    expect(panelProgram(p, false)?.library).toBe("storyboard");
    expect(panelProgram(p, true)).toBeNull();
    expect(panelProgram({ ...p, source: 'root = StoryboardStrip("Teaser", [])' }, false)).toBeNull();
    expect(panelProgram({ ...p, version: 2 }, false)).toBeNull();
  });

  it("a chat strip draws the board from the open canvas and can be pinned under its shots", async () => {
    const { doc, a, b, ad } = board();
    render(
      <PanelCanvas.Provider value={{ doc, frameId: ad, canvasId: "c1" }}>
        <GeneratedBlock libraryId="storyboard" version={1} source={strip([a, b])} />
      </PanelCanvas.Provider>,
    );
    expect(await screen.findByTestId("sbp-strip")).toBeTruthy();
    const off = registerPinHost({ doc, frameId: () => ad, viewCentre: () => ({ x: 0, y: 0 }), select: () => {}, nodeEl: () => null, reveal: () => {} });
    try {
      const r = pinGeneratedPanel({ libraryId: "storyboard", version: 1, source: strip([a, b]) });
      expect(r.ok).toBe(true);
      const p = getLivePanel(doc, (r as { id: string }).id)!;
      expect(p.targetIds).toEqual([a, b]);
      expect(p.top).toBeGreaterThan(getFrame(doc, a)!.top);
      expect(pinGeneratedPanel({ libraryId: "storyboard", version: 1, source: strip([ad]) })).toMatchObject({ ok: false, message: "Shot 1 of this panel is not on this canvas." });
    } finally {
      off();
    }
  });

  it("a pinned strip draws its board on the canvas", async () => {
    const { doc, a, b } = board();
    const id = pinLivePanel(doc, { libraryId: "storyboard", version: 1, source: strip([a, b]), targetIds: [a, b], x: 0, y: 1500, name: "Teaser" }, LOCAL);
    render(<LivePanelNode doc={doc} panel={getLivePanel(doc, id)!} frames={new Map()} canvasId="c1" zoom={1} selected={false} handles onPointerDown={() => {}} onResizeDown={() => {}} />);
    expect(await screen.findByTestId("sbp-strip")).toBeTruthy();
  });
});
