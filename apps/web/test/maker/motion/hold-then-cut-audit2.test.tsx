/** Audit 2026-12-15: the step list recognises 'hold-then-cut' and re-picking it keeps the start; swaps keep the layer's start. */
import { LOCAL, addText, createCanvasDoc, createFrame, frameChildren, getFrame, setAnim } from "@stash/doc";
import { presetSteps, type AnimStep } from "@stash/schema";
import { applyUpdate, encodeStateAsUpdate } from "yjs";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { MotionApi } from "@/maker/motion/api";
import { MotionPanel } from "@/maker/motion/MotionPanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup(steps: AnimStep[]) {
  let doc = createCanvasDoc();
  const id = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0, makeId: "m_" + "a".repeat(32), background: "#0e0e0e" }, LOCAL);
  const text = addText(doc, { frameId: id, text: "Hello", width: 400, height: 80 }, LOCAL);
  setAnim(doc, text, steps, LOCAL);
  const saved = encodeStateAsUpdate(doc);
  doc.destroy();
  doc = createCanvasDoc();
  applyUpdate(doc, saved);
  const idle = { job: null, output: null, fingerprint: null };
  const api: MotionApi = { ensureMake: vi.fn(), renderState: vi.fn(async () => idle), startRender: vi.fn(async () => idle), cancelRender: vi.fn(async () => idle), poster: vi.fn() } as never;
  render(<MotionPanel canvasId="c" doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[text]} api={api} />);
  return { doc, id, text };
}
const starts = (steps: readonly AnimStep[] | undefined) => (steps ?? []).map((s) => s.t);

it("shows 'Hold, then cut' for its own steps, and re-picking it does not move the start", () => {
  const { doc, id, text } = setup(presetSteps("hold-then-cut"));
  const swap = () => screen.getByTestId(`motion-swap-${text}`) as HTMLSelectElement;
  fireEvent.change(swap(), { target: { value: "hold-then-cut" } });
  fireEvent.change(swap(), { target: { value: "hold-then-cut" } });
  expect(starts(frameChildren(doc, id)[0]!.anim)).toEqual([0.4, 0.4]);
  expect(swap().selectedOptions[0]?.textContent).toBe("Hold, then cut");
});

it("swapping between hold-then-cut and a start-at-zero preset keeps the layer's start", () => {
  const { doc, id, text } = setup(presetSteps("fade-up").map((s) => ({ ...s, t: 0.2 })));
  const swap = () => screen.getByTestId(`motion-swap-${text}`) as HTMLSelectElement;
  expect(swap().selectedOptions[0]?.textContent).toBe("Fade up");
  fireEvent.change(swap(), { target: { value: "hold-then-cut" } });
  expect(starts(frameChildren(doc, id)[0]!.anim)).toEqual([0.6, 0.6]);
  expect(swap().selectedOptions[0]?.textContent).toBe("Hold, then cut");
  fireEvent.change(swap(), { target: { value: "fade-up" } });
  expect(starts(frameChildren(doc, id)[0]!.anim)).toEqual([0.2, 0.2]);
});
