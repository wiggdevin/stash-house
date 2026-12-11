/**
 * W1-A: storyboard shots look right on the canvas. A blank "Add shot" is dark (#151515) like a hand-made storyboard
 * frame; an empty shot shows its caption, shot type, camera and length on its own face (canvas chrome only: not in
 * the doc, not in the export), down to a stated floor; a shot with layers keeps today's look.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { addText, createCanvasDoc, createFrame, frameChildren, getFrame, joinMake, LOCAL, makeFrames, setFrameMake, setShot, setStyle, snapshot } from "@stash/doc";
import type { FrameNode, NativeNode } from "@stash/schema";
import { afterEach, describe, expect, it } from "vitest";
import type * as Y from "yjs";
import { FrameLayer } from "@/maker-canvas/FrameLayer";
import { newFrame } from "@/maker-canvas/insert";
import { addShot } from "@/maker/storyboard/model";
import { SHOT_FACE_MIN_PX, shotFaceMinZoom, shotMetaMinZoom } from "@/maker/storyboard/ShotFace";
import { frameHtml } from "@/library/server/export/frame-html";

afterEach(cleanup);

const MAKE = "m_" + "e".repeat(32);
const STEP = 1920 + 80;

function board(n: number) {
  const doc = createCanvasDoc();
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * STEP, y: 0, name: `Shot ${i + 1}`, background: "#151515" }, LOCAL);
    if (i === 0) setFrameMake(doc, id, MAKE, LOCAL);
    else joinMake(doc, id, MAKE, i, LOCAL);
    ids.push(id);
  }
  return { doc, ids };
}

function draw(doc: Y.Doc, frames: FrameNode[], zoom: number, selected: string[] = []) {
  const noop = () => undefined;
  const childrenOf = new Map<string, NativeNode[]>(frames.map((f) => [f.id, frameChildren(doc, f.id)]));
  render(
    <FrameLayer
      frames={frames}
      childrenOf={childrenOf}
      selected={new Set(selected)}
      zoom={zoom}
      view={{ left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 }}
      editingId={null}
      dropTargetId={null}
      guides={[]}
      onNodeDown={noop}
      onResizeDown={noop}
      onEditText={noop}
      onCommitText={noop}
      onCancelEdit={noop}
    />,
  );
}

describe("W1-A fill: the panel's blank Add shot", () => {
  it("a blank shot gets #151515; a duplicate keeps its source's fill; a hand-made frame is unchanged", () => {
    const { doc, ids } = board(2);
    setStyle(doc, [ids[1]!], { background: "#ff0000" }, LOCAL);
    const blank = addShot(doc, MAKE, ids[0]!, "blank") as { ids: string[] };
    const copy = addShot(doc, MAKE, ids[1]!, "duplicate") as { ids: string[] };
    expect(getFrame(doc, blank.ids[0]!)!.background).toBe("#151515");
    expect(getFrame(doc, copy.ids[0]!)!.background).toBe("#ff0000");
    const hand = newFrame(doc, "storyboard", "sb-wide", { x: 0, y: 9000 });
    expect(getFrame(doc, hand)!.background).toBe("#151515");
    // Other make types keep their own defaults.
    expect(getFrame(doc, newFrame(doc, "site", "site-desktop", { x: 0, y: 20000 }))!.background).toBe("#fdfdfd");
    expect(getFrame(doc, createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 30000 }, LOCAL))!.background).toBe("#ffffff");
  });
});

describe("W1-A empty-shot face", () => {
  it("an empty shot shows its caption, shot type, camera and length on its face, selected or not", () => {
    const { doc, ids } = board(2);
    setShot(doc, ids[1]!, { shotCaption: "She opens the door", shotType: "medium", shotCamera: "push-in", shotDurationS: 3 }, LOCAL);
    draw(doc, makeFrames(doc, MAKE), 0.25);
    const face = screen.getByTestId(`sb-face-${ids[1]}`);
    expect(face.textContent).toContain("She opens the door");
    expect(face.textContent).toContain("Medium");
    expect(face.textContent).toContain("Push in");
    expect(face.textContent).toContain("3 s");
    // It replaces the generic drop hint, and the unset keys read the shot defaults.
    expect(screen.queryByTestId(`maker-frame-empty-${ids[1]}`)).toBeNull();
    expect(screen.getByTestId(`sb-face-${ids[0]}`).textContent).toMatch(/Wide.*Static.*2 s/);
  });

  it("is sized with the frame (world px, not screen px) and takes the text colour of its fill", () => {
    const { doc, ids } = board(1);
    setShot(doc, ids[0]!, { shotCaption: "Night street" }, LOCAL);
    const light = createFrame(doc, { makeType: "storyboard", presetId: "sb-square", x: 0, y: 5000, background: "#f4f1ea" }, LOCAL);
    draw(doc, [getFrame(doc, ids[0]!)!, getFrame(doc, light)!], 0.25, [ids[0]!]);
    const a = screen.getByTestId(`sb-face-caption-${ids[0]}`);
    // 1080 short side: the caption is a fixed share of it at any zoom.
    expect(parseFloat(a.style.fontSize)).toBeCloseTo(1080 * 0.1, 0);
    expect(parseFloat(screen.getByTestId(`sb-face-meta-${ids[0]}`).style.fontSize)).toBeCloseTo(1080 * 0.08, 0);
    expect(screen.getByTestId(`sb-face-${ids[0]}`).style.color).toBe("rgb(253, 253, 253)");
    expect(screen.getByTestId(`sb-face-${light}`).style.color).toBe("rgb(14, 14, 14)");
  });

  it("a filled shot (it has a layer) shows no face", () => {
    const { doc, ids } = board(1);
    setShot(doc, ids[0]!, { shotCaption: "Night street" }, LOCAL);
    addText(doc, { frameId: ids[0]!, text: "INT. NIGHT", width: 400, height: 80 }, LOCAL);
    draw(doc, makeFrames(doc, MAKE), 0.25);
    expect(screen.queryByTestId(`sb-face-${ids[0]}`)).toBeNull();
  });

  it(`is gone below the floor (${SHOT_FACE_MIN_PX} screen px of caption) and shown at it`, () => {
    const { doc, ids } = board(1);
    const floor = shotFaceMinZoom(getFrame(doc, ids[0]!)!);
    expect(SHOT_FACE_MIN_PX).toBe(7);
    expect(floor).toBeCloseTo(7 / (1080 * 0.1), 5);
    draw(doc, makeFrames(doc, MAKE), floor * 0.99);
    expect(screen.queryByTestId(`sb-face-${ids[0]}`)).toBeNull();
    cleanup();
    draw(doc, makeFrames(doc, MAKE), floor);
    expect(screen.getByTestId(`sb-face-${ids[0]}`)).toBeTruthy();
  });

  it("fix batch 1 (WARN 4): the detail line hides under 7 screen px, before the caption; it reads at opacity 0.8 or more", () => {
    const { doc, ids } = board(1);
    const f = getFrame(doc, ids[0]!)!;
    const meta = shotMetaMinZoom(f);
    expect(meta).toBeCloseTo(7 / (1080 * 0.08), 5);
    expect(meta).toBeGreaterThan(shotFaceMinZoom(f));
    draw(doc, makeFrames(doc, MAKE), meta * 0.99);
    expect(screen.getByTestId(`sb-face-caption-${ids[0]}`)).toBeTruthy();
    expect(screen.queryByTestId(`sb-face-meta-${ids[0]}`)).toBeNull();
    cleanup();
    draw(doc, makeFrames(doc, MAKE), meta);
    const line = screen.getByTestId(`sb-face-meta-${ids[0]}`);
    expect(parseFloat(line.style.opacity)).toBeGreaterThanOrEqual(0.8);
    expect(parseFloat(line.style.fontSize) * meta).toBeCloseTo(7, 5);
  });

  it("fix batch 1 (WARN 5): a transparent fill is read over the dark canvas, so its face is light", () => {
    const doc = createCanvasDoc();
    const clear = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0, background: "#15151500" }, LOCAL);
    const half = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 3000, background: "#f4f1ea80" }, LOCAL);
    draw(doc, [getFrame(doc, clear)!, getFrame(doc, half)!], 0.25);
    expect(screen.getByTestId(`sb-face-${clear}`).style.color).toBe("rgb(253, 253, 253)");
    // Half-opaque cream over #0e0e0e is mid grey (about #818080): dark text still has more contrast.
    expect(screen.getByTestId(`sb-face-${half}`).style.color).toBe("rgb(14, 14, 14)");
  });

  it("other empty frames keep the drop hint", () => {
    const doc = createCanvasDoc();
    const ad = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    draw(doc, [getFrame(doc, ad)!], 0.25, [ad]);
    expect(screen.getByTestId(`maker-frame-empty-${ad}`)).toBeTruthy();
    expect(screen.queryByTestId(`sb-face-${ad}`)).toBeNull();
  });

  it("is chrome: not in the doc and not in the frame export", () => {
    const { doc, ids } = board(1);
    setShot(doc, ids[0]!, { shotCaption: "Unique caption 7f3a", shotType: "close" }, LOCAL);
    const before = JSON.stringify(snapshot(doc));
    draw(doc, makeFrames(doc, MAKE), 0.25);
    expect(screen.getByTestId(`sb-face-${ids[0]}`).textContent).toContain("Unique caption 7f3a");
    expect(JSON.stringify(snapshot(doc))).toBe(before);
    expect(frameChildren(doc, ids[0]!)).toHaveLength(0);
    const html = frameHtml({ frame: getFrame(doc, ids[0]!)!, children: [], fonts: new Map() });
    expect(html).not.toContain("Unique caption 7f3a");
    expect(html).not.toContain("Close-up");
    expect(html).not.toContain("sb-face");
  });
});
