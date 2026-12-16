/**
 * W1-D: the chip names a selected frame. The words (scopeText, shared by the composer chip and the turn line), the
 * turn line from a start event's scope, and the live composer chip, which follows a rename and a new layer.
 */
import { addText, createCanvasDoc, createFrame, LOCAL, pinLivePanel, placeItem } from "@stash/doc";
import type { AgentFocusScope } from "@stash/schema";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canvasContextText } from "@/agent-ui/CanvasAgentLayer";
import { __resetAgentStores } from "@/agent-ui/store";
import { inspirationText, scopeText } from "@/agent-ui/thread";
import { json, mockFetch } from "./helpers";
import { renderLayer } from "./layer";

beforeEach(() => __resetAgentStores());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const frame = (name: string, layers: number, id = name) => ({ id, name, makeType: "ad", layers });
const sel = (frames: AgentFocusScope["frames"], over: Partial<AgentFocusScope> = {}): AgentFocusScope => ({ frames, frameCount: frames.length, via: "selected", others: 0, ...over });
const none = { items: 0, onCanvas: 0 };

describe("scopeText", () => {
  it("one frame: its name and layers; an empty frame says no layers", () => {
    expect(scopeText(sel([frame("Spring ad", 3)]), none)).toBe("Frame: Spring ad · 3 layers");
    expect(scopeText(sel([frame("Words", 1)]), none)).toBe("Frame: Words · 1 layer");
    expect(scopeText(sel([frame("Shot 1", 0)]), none)).toBe("Frame: Shot 1 · no layers");
    expect(scopeText(sel([frame("", 0)]), none)).toBe("Frame: Untitled · no layers");
  });

  it("a frame plus cards, several frames, more frames than listed", () => {
    expect(scopeText(sel([frame("Spring ad", 3)], { others: 2 }), none)).toBe("Frame: Spring ad · 3 layers · +2 selected");
    expect(scopeText(sel([frame("A", 3), frame("B", 0), frame("C", 4)]), none)).toBe("3 frames · 7 layers");
    expect(scopeText(sel([frame("A", 3)], { frameCount: 10 }), none)).toBe("10 frames");
  });

  it("a frame reached through a layer or a panel is named as context", () => {
    expect(scopeText(sel([frame("Spring ad", 3)], { via: "child", others: 2 }), none)).toBe("Frame: Spring ad · 2 selected");
    expect(scopeText(sel([frame("Spring ad", 3)], { via: "panel", others: 1 }), none)).toBe("Frame: Spring ad · from a panel");
  });

  it("a layer plus a card: one inside the frame, one outside (fix batch 1, WARN 4)", () => {
    expect(scopeText(sel([frame("Spring ad", 3)], { via: "child", others: 1, inside: 1 }), none)).toBe("Frame: Spring ad · 1 selected · +1 outside");
    expect(scopeText(sel([frame("Spring ad", 3)], { via: "child", others: 0, inside: 2 }), none)).toBe("Frame: Spring ad · 2 selected");
  });

  it("no frame: the selected items, else the canvas as reference; never 'N items on this canvas'", () => {
    const loose = sel([], { frameCount: 0, via: null, others: 2 });
    expect(scopeText(loose, { items: 2, onCanvas: 9 })).toBe("Using 2 selected");
    expect(scopeText(loose, { items: 0, onCanvas: 9 })).toBe("2 selected · canvas for reference");
    expect(scopeText(loose, none)).toBe("2 selected");
    for (const s of [loose, sel([frame("A", 0)])]) expect(scopeText(s, { items: 0, onCanvas: 9 })).not.toMatch(/items? on this canvas/);
  });
});

describe("the turn line reads the start event's scope", () => {
  it("scope first; old records without it read as before", () => {
    expect(inspirationText({ source: "none", count: 0, total: 0, scope: sel([frame("Shot 1", 0)]) })).toBe("Frame: Shot 1 · no layers");
    expect(inspirationText({ source: "selection", count: 2, total: 2, scope: sel([frame("Spring ad", 3)]) })).toBe("Frame: Spring ad · 3 layers");
    expect(inspirationText({ source: "canvas", count: 9, total: 9, scope: sel([], { frameCount: 0, via: null, others: 1 }) })).toBe("1 selected · canvas for reference");
    expect(inspirationText({ source: "canvas", count: 12, total: 12 })).toBe("Using 12 items on this canvas");
  });
});

describe("canvasContextText", () => {
  it("with no selection keeps today's words", () => {
    expect(canvasContextText(0, 4, null)).toBe("Using 4 items on this canvas");
    expect(canvasContextText(0, 0, null)).toBe("Sees this canvas and your library");
    expect(canvasContextText(2, 4, null)).toBe("Using 2 selected");
  });
});

describe("the composer chip", () => {
  const open = async () => {
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    return within(await screen.findByTestId("agent-dock")).getByTestId("agent-context");
  };

  it("names the selected frame and follows a rename and a new layer", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    const doc = createCanvasDoc();
    const F = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Spring ad", x: 0, y: 0 }, LOCAL);
    addText(doc, { frameId: F, width: 300, height: 60, text: "Headline" }, LOCAL);
    const focusNodes = vi.fn();
    renderLayer({ doc, selectedNodeIds: [F], nodes: [], focusNodes });
    const chip = await open();
    fireEvent.click(screen.getByRole("button", { name: /Show selection · Frame: Spring ad/ }));
    expect(focusNodes).toHaveBeenCalledWith([F]);
    expect(chip.textContent).toBe("Frame: Spring ad · 1 layer");
    act(() => {
      addText(doc, { frameId: F, width: 300, height: 60, text: "Sub" }, LOCAL);
      (doc.getMap("artboards").get(F) as { set(k: string, v: unknown): void }).set("name", "Summer ad");
    });
    expect(chip.textContent).toBe("Frame: Summer ad · 2 layers");
  });

  it.each([
    ["a panel and a stale id", (p: string) => [p, "gone"], "Frame: Spring ad · from a panel"],
    ["a panel listed twice", (p: string) => [p, p], "Frame: Spring ad · from a panel"],
    ["a layer and a root card", (_p: string, l: string, card: string) => [l, card], "Frame: Spring ad · 1 selected · +1 outside"],
  ] as const)("live chip, %s (fix batch 1, WARN 4)", async (_n, ids, words) => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    const doc = createCanvasDoc();
    const F = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Spring ad", x: 0, y: 0 }, LOCAL);
    const l = addText(doc, { frameId: F, width: 300, height: 60, text: "Headline" }, LOCAL);
    const p = pinLivePanel(doc, { libraryId: "chat", version: 1, source: 'root = Palette("Tide", ["#112233"])', targetIds: [F], x: 0, y: -3000, name: "Tide" }, LOCAL);
    const card = placeItem(doc, { itemId: "u_" + "a".repeat(32), itemKind: "image", x: 0, y: 4000 }, LOCAL);
    renderLayer({ doc, selectedNodeIds: [...ids(p, l, card)], nodes: [] });
    expect((await open()).textContent).toBe(words);
  });

  it("an empty frame says no layers; stale ids alone keep the canvas words", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    const doc = createCanvasDoc();
    const E = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Blank", x: 0, y: 0 }, LOCAL);
    renderLayer({ doc, selectedNodeIds: [E], nodes: [] });
    expect((await open()).textContent).toBe("Frame: Blank · no layers");
    cleanup();
    renderLayer({ doc, selectedNodeIds: ["gone"], nodes: [] });
    expect((await open()).textContent).toBe("Sees this canvas and your library");
  });
});
