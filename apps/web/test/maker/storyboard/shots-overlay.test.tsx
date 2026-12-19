import { addText, createFrame, frameChildren, getFrame, LOCAL, makeFrames, setShot, setStyle, snapshot } from "@stash/doc";
import type { FrameNode, NativeNode } from "@stash/schema";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type * as Y from "yjs";
import { frameHtml } from "@/library/server/export/frame-html";
import { FrameLayer } from "@/maker-canvas/FrameLayer";
import { newFrame } from "@/maker-canvas/insert";
import { addShot } from "@/maker/storyboard/model";
import { Overlay } from "@/maker/storyboard/overlay";
import { SHOT_FACE_MIN_PX, shotFaceMinZoom, shotMetaMinZoom } from "@/maker/storyboard/ShotFace";
import { makeBoard } from "./helpers";

afterEach(cleanup);
const MAKE = "m_" + "e".repeat(32);
const board = (n: number) => makeBoard(n, MAKE, { background: "#151515" });

function draw(doc: Y.Doc, frames: FrameNode[], zoom: number, selected: string[] = []) {
  const noop = () => undefined;
  render(
    <FrameLayer
      frames={frames} childrenOf={new Map<string, NativeNode[]>(frames.map((f) => [f.id, frameChildren(doc, f.id)]))}
      selected={new Set(selected)} zoom={zoom} view={{ left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 }}
      editingId={null} dropTargetId={null} guides={[]} onNodeDown={noop} onResizeDown={noop} onEditText={noop} onCommitText={noop} onCancelEdit={noop}
    />,
  );
}

describe("ShotFace, blank fill defaults, and StoryboardOverlay zoom levels", () => {
  it("uses dark fill for blank storyboard shots, preserves duplicate fill, and leaves other make types unchanged", () => {
    const { doc, ids } = board(2);
    setStyle(doc, [ids[1]!], { background: "#ff0000" }, LOCAL);
    expect([
      getFrame(doc, (addShot(doc, MAKE, ids[0]!, "blank") as { ids: string[] }).ids[0]!)!.background,
      getFrame(doc, (addShot(doc, MAKE, ids[1]!, "duplicate") as { ids: string[] }).ids[0]!)!.background,
      getFrame(doc, newFrame(doc, "storyboard", "sb-wide", { x: 0, y: 9000 }))!.background,
      getFrame(doc, newFrame(doc, "site", "site-desktop", { x: 0, y: 20000 }))!.background,
    ]).toEqual(["#151515", "#ff0000", "#151515", "#fdfdfd"]);
  });

  it("draws ShotFace on empty shots with world sizing, composited contrast, zoom floors, and zero doc/export leakage", () => {
    const { doc, ids } = board(2);
    setShot(doc, ids[1]!, { shotCaption: "She opens the door", shotType: "medium", shotCamera: "push-in", shotDurationS: 3 }, LOCAL);
    const light = createFrame(doc, { makeType: "storyboard", presetId: "sb-square", x: 0, y: 5000, background: "#f4f1ea" }, LOCAL);
    const clear = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 8000, background: "#15151500" }, LOCAL);
    const half = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 11000, background: "#f4f1ea80" }, LOCAL);
    const ad = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 14000 }, LOCAL);

    const before = JSON.stringify(snapshot(doc));
    draw(doc, [...makeFrames(doc, MAKE), ...[light, clear, half, ad].map((id) => getFrame(doc, id)!)], 0.25, [ids[0]!, ad]);
    expect(JSON.stringify(snapshot(doc))).toBe(before);
    expect(screen.getByTestId(`sb-face-${ids[1]}`).textContent).toMatch(/She opens the door.*Medium.*Push in.*3 s/);
    expect(screen.getByTestId(`sb-face-${ids[0]}`).textContent).toMatch(/Wide.*Static.*2 s/);
    expect(parseFloat(screen.getByTestId(`sb-face-caption-${ids[0]}`).style.fontSize)).toBeCloseTo(108, 0);
    expect([ids[0], light, clear, half].map((id) => screen.getByTestId(`sb-face-${id}`).style.color)).toEqual(["rgb(253, 253, 253)", "rgb(14, 14, 14)", "rgb(253, 253, 253)", "rgb(14, 14, 14)"]);
    expect(screen.getByTestId(`maker-frame-empty-${ad}`)).toBeTruthy();
    expect(frameHtml({ frame: getFrame(doc, ids[1]!)!, children: [], fonts: new Map() })).not.toMatch(/She opens the door|sb-face/);
    cleanup();

    const f = getFrame(doc, ids[0]!)!, floor = shotFaceMinZoom(f), meta = shotMetaMinZoom(f);
    expect(SHOT_FACE_MIN_PX).toBe(7);
    draw(doc, [f], floor * 0.99); expect(screen.queryByTestId(`sb-face-${f.id}`)).toBeNull(); cleanup();
    draw(doc, [f], meta * 0.99); expect([!!screen.getByTestId(`sb-face-caption-${f.id}`), screen.queryByTestId(`sb-face-meta-${f.id}`)]).toEqual([true, null]); cleanup();
    draw(doc, [f], meta); expect(parseFloat(screen.getByTestId(`sb-face-meta-${f.id}`).style.opacity)).toBeGreaterThanOrEqual(0.8); cleanup();
    addText(doc, { frameId: ids[0]!, text: "INT. NIGHT", width: 400, height: 80 }, LOCAL);
    draw(doc, [getFrame(doc, ids[0]!)!], 0.25);
    expect(screen.queryByTestId(`sb-face-${ids[0]}`)).toBeNull();
  });

  it("hides overlay card lines cleanly at low zoom levels", () => {
    const { doc, ids } = board(2);
    setShot(doc, ids[0]!, { shotCaption: "Caption 1" }, LOCAL);
    const StoryboardOverlay = Overlay!, fs = makeFrames(doc, MAKE);
    const at = (zoom: number) => render(<StoryboardOverlay canvasId="c" doc={doc} frames={fs} childrenOf={new Map()} selected={new Set()} zoom={zoom} />);
    at(1); expect(screen.getByTestId("sb-card-1").textContent).toContain("Caption 1"); cleanup();
    at(0.4); expect([screen.getByTestId("sb-card-1").textContent!.includes("Shot 1"), screen.getByTestId("sb-card-1").textContent!.includes("Caption 1")]).toEqual([true, false]); cleanup();
    at(0.12); expect(screen.queryByTestId("sb-card-1")).toBeNull();
  });
});
