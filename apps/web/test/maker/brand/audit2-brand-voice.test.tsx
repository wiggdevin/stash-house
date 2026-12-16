/** Brand-kit panel, audit 2026-12-15: the Voice field follows a build, and typing keeps the derived words. */
import { LOCAL, createCanvasDoc, createFrame, frameChildren, getFrame } from "@stash/doc";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Panel as BrandPanel } from "@/maker/panels/brand-kit";
import { addPick, clearPicks } from "@/maker/picks";
import { mockFetch } from "./helpers";

const CANVAS = "c-brand-voice";

afterEach(() => {
  cleanup();
  clearPicks(CANVAS);
  vi.unstubAllGlobals();
});

describe("Voice field (audit 2026-12-15)", () => {
  it("brand-kit.tsx:53 shows the derived voice after Build, and typing adds to it", async () => {
    mockFetch();
    addPick(CANVAS, { itemId: "fx-photo", part: null, role: "background" });
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 0 }, LOCAL);
    render(<BrandPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, frameId)!} selectedNodeIds={[frameId]} />);
    await waitFor(() => expect(screen.getByTestId("brand-pick-fx-photo").textContent).toBe("Dune photo"));
    fireEvent.click(screen.getByTestId("brand-build"));
    await waitFor(() => expect(screen.getByTestId("brand-voice")).toBeTruthy());
    const drawn = frameChildren(doc, frameId).find((n) => n.name === "brand.voice");
    expect(drawn?.type === "text" ? drawn.text : "").toBeTruthy();
    const field = screen.getByTestId("brand-voice") as HTMLInputElement;
    await waitFor(() => expect(field.value).not.toBe(""));
    const derived = field.value;
    expect(derived).toBe((drawn?.type === "text" ? drawn.text : "").split(" · ").join(", "));
    fireEvent.change(field, { target: { value: `${derived}, bold` } });
    await waitFor(() => {
      const n = frameChildren(doc, frameId).find((x) => x.name === "brand.voice");
      expect(n?.type === "text" ? n.text : "").toBe([...derived.split(", "), "bold"].join(" · "));
    });
    // A trailing comma while typing is kept, not reset from the kit.
    fireEvent.change(field, { target: { value: `${derived}, bold, ` } });
    expect((screen.getByTestId("brand-voice") as HTMLInputElement).value).toBe(`${derived}, bold, `);
  });
});
