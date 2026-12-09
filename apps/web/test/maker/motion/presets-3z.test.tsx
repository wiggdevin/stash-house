/**
 * 3z WARN 13: the preset previews say what a press does ("Choose a preset to apply it to <layer>"), are outlined so a
 * dark frame does not vanish into the panel, and the applied preset is labelled "Applied". Under reduced motion the
 * disabled Play is explained on screen, not only in a title.
 */
import { LOCAL, addText, createCanvasDoc, createFrame, getFrame } from "@stash/doc";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MotionApi } from "@/maker/motion/api";
import { MotionPanel } from "@/maker/motion/MotionPanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup() {
  const doc = createCanvasDoc();
  const id = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0, makeId: "m_" + "a".repeat(32), background: "#0e0e0e" }, LOCAL);
  const text = addText(doc, { frameId: id, text: "Hello", width: 400, height: 80 }, LOCAL);
  const idle = { job: null, output: null, fingerprint: null };
  const api: MotionApi = { ensureMake: vi.fn(), renderState: vi.fn(async () => idle), startRender: vi.fn(async () => idle), cancelRender: vi.fn(async () => idle), poster: vi.fn() } as never;
  render(<MotionPanel canvasId="c" doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[text]} api={api} />);
}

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
