/**
 * Audit wave 3 (2026-12-15), genui batch: Rebuild on an unreadable ItemGrid asks for a grid, a flow map on a screen with
 * no make yet does not say its screens left the canvas, a motion number field neither commits an empty value nor keeps
 * a refused one, the still picker drops a pick once it is the current still, and the arrival tray says the saves did
 * not load when every item read failed.
 */
import { createCanvasDoc, createFrame, joinMake, LOCAL, setFrameMake, type LayerSourceItem } from "@stash/doc";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ChatRequest } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { panelKind } from "@/agent-server/genui";
import { GeneratedBlock } from "@/genui/GeneratedBlock";
import { PanelAnswer, PanelCanvas } from "@/genui/host";
import { NumberField } from "@/genui/lib/motion/fields";
import { storyboardProgram } from "@/genui/lib/storyboard/source";
import { TrayBlock } from "@/genui/lib/tray/TrayBlock";
import { TRAY_SOURCE } from "@/genui/lib/tray/source";
import { addPick, clearPicks } from "@/maker/picks";
import { setShotStill } from "@/maker/storyboard/model";
import { StoryboardPanelHost } from "@/maker/storyboard/PanelHost";

beforeAll(() => {
  Element.prototype.scrollTo ??= function scrollTo() {};
});
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Rebuild on an unreadable ItemGrid (neon-maker-canvas-genui-r1-7)", () => {
  it("asks for the grid again, in words panelKind routes to ItemGrid", () => {
    const answer = vi.fn();
    render(
      <PanelAnswer.Provider value={answer}>
        <GeneratedBlock libraryId="chat" version={1} source={"root = ItemGrid(42)"} />
      </PanelAnswer.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Rebuild" }));
    expect(answer).toHaveBeenCalledTimes(1);
    const message = answer.mock.calls[0]![0] as string;
    const req = { scope: { type: "library" }, message, context: { surface: "library", selectedNodeIds: [], itemIds: [] } } as unknown as ChatRequest;
    expect(panelKind(req)).toBe("ItemGrid");
  });
});

describe("FlowMap on an app screen with no make yet (neon-maker-canvas-genui-r1-3)", () => {
  it("does not say the screens left the canvas, and shows the flow once the screen has a make", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    const doc = createCanvasDoc();
    const s1 = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: 0, y: 0, name: "Home" }, LOCAL);
    render(
      <PanelCanvas.Provider value={{ doc, frameId: null, canvasId: "main", focusNodes: () => {} }}>
        <GeneratedBlock libraryId="app" version={1} source={`root = FlowMap("Checkout", ${JSON.stringify([s1])})`} />
      </PanelCanvas.Provider>,
    );
    const panel = await screen.findByTestId("app-flow-panel");
    expect(panel.textContent).not.toContain("no longer on this canvas");
    act(() => {
      setFrameMake(doc, s1, "m_" + "c".repeat(32), LOCAL);
    });
    expect(await screen.findAllByTestId("app-flow-tile")).toHaveLength(1);
  });
});

describe("motion NumberField (neon-maker-canvas-genui-r1-2)", () => {
  it("an emptied field commits nothing and shows the stored value again", () => {
    const onCommit = vi.fn();
    render(<NumberField label="Start" value={1.5} onCommit={onCommit} testId="nf" />);
    const input = screen.getByTestId("nf") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    expect(onCommit).not.toHaveBeenCalled();
    expect(input.value).toBe("1.5");
  });
  it("a value the intent refuses (the stored value does not change) does not stay in the input", () => {
    const onCommit = vi.fn();
    render(<NumberField label="Start" value={1.5} onCommit={onCommit} testId="nf" />);
    const input = screen.getByTestId("nf") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "20" } });
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledWith(20);
    expect((screen.getByTestId("nf") as HTMLInputElement).value).toBe("1.5");
  });
});

describe("ShotStillPicker after Set as still (neon-maker-canvas-genui-r1-6)", () => {
  const CANVAS = "c_audit3_still";
  const MAKE = "m_" + "9".repeat(32);
  const PHOTO: LayerSourceItem = { id: "it_a3_photo", kind: "image", title: "Dusk street", payload: { media: { root: "store", path: "p/photo.png" }, width: 1600, height: 900 } };
  const PHOTO2: LayerSourceItem = { id: "it_a3_photo2", kind: "image", title: "Neon sign", payload: { media: { root: "store", path: "p/photo2.png" }, width: 1600, height: 900 } };
  afterEach(() => clearPicks(CANVAS));

  it("the applied pick is no longer chosen, and Set as still is disabled", async () => {
    const items = new Map([PHOTO, PHOTO2].map((i) => [`/api/items/${i.id}`, i]));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (items.has(url) ? Response.json({ item: items.get(url) }) : new Response(null, { status: 404 }))));
    const doc = createCanvasDoc();
    const ids = [0, 1].map((i) => {
      const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * 2000, y: 0, name: `Shot ${i + 1}` }, LOCAL);
      if (i === 0) setFrameMake(doc, id, MAKE, LOCAL);
      else joinMake(doc, id, MAKE, i, LOCAL);
      return id;
    });
    expect(setShotStill(doc, MAKE, ids[0]!, PHOTO, null, LOCAL).ok).toBe(true);
    addPick(CANVAS, { itemId: PHOTO.id, role: "background" });
    addPick(CANVAS, { itemId: PHOTO2.id, role: "background" });
    const source = `root = ShotStillPicker("Shot 1", ${JSON.stringify(ids[0])})`;
    render(<StoryboardPanelHost doc={doc} canvasId={CANVAS} source={source} program={storyboardProgram(source)!} />);
    await waitFor(() => expect(screen.getAllByTestId("sbp-pick")).toHaveLength(2));
    const other = screen.getAllByTestId("sbp-pick")[1]!;
    fireEvent.click(other);
    expect(other.getAttribute("aria-checked")).toBe("true");
    expect((screen.getByTestId("sbp-set-still") as HTMLButtonElement).disabled).toBe(false);
    // The chosen pick becomes the shot's still (what Set as still does).
    act(() => {
      expect(setShotStill(doc, MAKE, ids[0]!, PHOTO2, null, LOCAL).ok).toBe(true);
    });
    await waitFor(() => expect(screen.getAllByTestId("sbp-pick")[1]!.hasAttribute("disabled")).toBe(true));
    const now = screen.getAllByTestId("sbp-pick")[1]!;
    expect(now.getAttribute("aria-checked")).toBe("false");
    // The ring leaves through its exit animation.
    await waitFor(() => expect(screen.queryByTestId("sbp-pick-ring")).toBeNull());
    expect((screen.getByTestId("sbp-set-still") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("arrival tray when every item read fails (astra-maker-canvas-genui-r1-7)", () => {
  it("says the saves did not load and offers Try again, not 'Nothing saved'", async () => {
    const s = FIXTURES.image;
    const row = { id: "s-1", kind: s.kind, title: "Poster", summary: null, tags: [], colors: [], boards: [], cover: s.cover, playable: null, source: "extension", sourceUrl: null, packetType: null, assetCount: 1, typefaces: [], hasPrompt: false, commercialUse: false, origin: "user" };
    const fetchMock = vi.fn(async (url: string) => (url.startsWith("/api/items?") ? Response.json({ items: [row], pageInfo: { nextCursor: null, total: 1 } }) : new Response("{}", { status: 500 })));
    vi.stubGlobal("fetch", fetchMock);
    render(<TrayBlock source={TRAY_SOURCE} />);
    expect(await screen.findByText(/Recent saves did not load/)).toBeTruthy();
    // The list parsed and its one item was read (and failed): not a malformed list that never reached the item reads.
    expect(fetchMock.mock.calls.map(([u]) => u)).toContain("/api/items/s-1");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(/Nothing saved from the browser yet/)).toBeNull();
  });
});
