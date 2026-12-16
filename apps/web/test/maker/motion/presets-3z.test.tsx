/**
 * 3z WARN 13: the preset previews say what a press does ("Choose a preset to apply it to <layer>"), are outlined so a
 * dark frame does not vanish into the panel, and the applied preset is labelled "Applied". Under reduced motion the
 * disabled Play is explained on screen, not only in a title.
 */
import { LOCAL, addText, createCanvasDoc, createFrame, frameChildren, getFrame, setAnim } from "@stash/doc";
import { cubicBezier, poseAt, type AnimStep } from "@stash/schema";
import { applyUpdate, encodeStateAsUpdate } from "yjs";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MotionApi } from "@/maker/motion/api";
import { MotionPanel } from "@/maker/motion/MotionPanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup(steps?: AnimStep[]) {
  let doc = createCanvasDoc();
  const id = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0, makeId: "m_" + "a".repeat(32), background: "#0e0e0e" }, LOCAL);
  const text = addText(doc, { frameId: id, text: "Hello", width: 400, height: 80 }, LOCAL);
  if (steps) {
    setAnim(doc, text, steps, LOCAL);
    const saved = encodeStateAsUpdate(doc);
    doc.destroy();
    doc = createCanvasDoc();
    applyUpdate(doc, saved);
  }
  const idle = { job: null, output: null, fingerprint: null };
  const api: MotionApi = { ensureMake: vi.fn(), renderState: vi.fn(async () => idle), startRender: vi.fn(async () => idle), cancelRender: vi.fn(async () => idle), poster: vi.fn() } as never;
  render(<MotionPanel canvasId="c" doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[text]} api={api} />);
  return { doc, id, text };
}

it("reopens the original slide as Custom and plays its stored fast ease-out unchanged", () => {
  const original: AnimStep[] = [
    { prop: "opacity", t: 0, dur: 0.5, from: 0, to: 1, ease: "easeOutExpo" },
    { prop: "x", t: 0, dur: 0.65, from: -120, to: 0, ease: "easeOutExpo" },
  ];
  const { doc, id, text } = setup(original);
  const selected = (key: string) => (screen.getByTestId(key) as HTMLSelectElement).selectedOptions[0]?.textContent;
  expect(selected(`motion-swap-${text}`)).toBe("Custom");
  expect(selected(`motion-step-${text}-1-ease`)).toBe("Fast ease-out");
  const stored = frameChildren(doc, id)[0]!.anim;
  expect(stored).toEqual(original);
  for (const fps of [24, 30]) {
    for (let i = 0; i < fps; i++) {
      const t = Math.round(i / fps * 1000) / 1000;
      expect(poseAt(stored, t).x).toBe(-120 + 120 * cubicBezier(0.16, 1, 0.3, 1, t / 0.65));
    }
  }
});

describe("3z WARN 13: preset previews explain what they do", () => {
  it("says what a press applies, outlines each preview and labels the applied one", async () => {
    setup();
    expect(screen.getByTestId("motion-audition-target").textContent).toBe("Choose a preset to apply it to Hello.");
    const tile = screen.getByTestId("motion-preset-fade-up");
    expect(tile.querySelector("div[aria-hidden]")!.className).toMatch(/ring-1/);
    expect(screen.queryByTestId("motion-preset-applied")).toBeNull();
    fireEvent.click(tile);
    await waitFor(() => expect(tile.querySelector("[data-testid=motion-preset-applied]")?.textContent).toContain("Applied"));
  });

  it("under reduced motion the disabled Play is explained on screen", () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    setup();
    const note = screen.getByTestId("motion-reduced-note");
    expect(note.textContent).toBe("Reduced motion is on. Drag the timeline to preview.");
    const play = screen.getByTestId("motion-play") as HTMLButtonElement;
    expect(play.disabled).toBe(true);
    expect(play.getAttribute("aria-describedby")).toBe(note.id);
  });
});
