/**
 * Wave 3 verify R2: a wave 2 document must look exactly as it did at 33e0759. A frame saved with no fill
 * (`background: null`) and off-white text (#fdfdfd, the old default) drew on the dark canvas gray; the design BLOCK 1
 * fix made it white, so the text vanished on upgrade. The fixture is raw wave 2 node JSON written into the doc (not
 * made through createFrame). New work gets canvas == export another way: every new frame has an explicit fill.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL } from "@stash/doc";
import type { FrameNode, MakeType, NativeNode } from "@stash/schema";
import { FrameLayer } from "@/maker-canvas/FrameLayer";
import { insertIntoFrame, newFrame } from "@/maker-canvas/insert";
import { frameHtml } from "@/library/server/export/frame-html";

afterEach(cleanup);

const LEGACY_CANVAS = "rgb(var(--gray-950))";
const WAVE2: { makeType: MakeType; presetId: string; width: number; height: number }[] = [
  { makeType: "board", presetId: "board-free", width: 2400, height: 1600 },
  { makeType: "ad", presetId: "ad-square", width: 1080, height: 1080 },
  { makeType: "brand-kit", presetId: "brand-page", width: 1920, height: 1080 },
  { makeType: "site", presetId: "site-desktop", width: 1440, height: 900 },
  { makeType: "clip", presetId: "clip-wide", width: 1920, height: 1080 },
];

/** A wave 2 frame and its headline exactly as the old app saved them: no fill, #fdfdfd text. */
function loadWave2(doc: Y.Doc, t: (typeof WAVE2)[number], i: number): string {
  const id = `legacy-${t.makeType}`;
  const raw = (o: Record<string, unknown>) => {
    const m = new Y.Map<unknown>();
    for (const [k, v] of Object.entries(o)) m.set(k, v);
    return m;
  };
  const stamp = { createdBy: "local-user", createdAt: "2026-11-20T10:00:00.000Z", updatedAt: "2026-11-20T10:00:00.000Z" };
  const left = i * 3000;
  doc.getMap("artboards").set(id, raw({ id, type: "frame", name: `Old ${t.makeType}`, orderIndex: `a${2 * i}`, parentId: null, left, top: 0, width: t.width, height: t.height, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, makeType: t.makeType, presetId: t.presetId, background: null, makeId: null, page: 0, ...stamp }));
  doc.getMap("artboards").set(`${id}-text`, raw({ id: `${id}-text`, type: "text", name: "Headline", orderIndex: `a${2 * i + 1}`, parentId: id, left, top: 0, width: 600, height: 120, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, text: "Launch day", fontFamily: "Inter Variable", fontItemId: null, fontSize: 48, fontWeight: 500, fontStyle: "normal", lineHeight: 1.2, letterSpacing: 0, color: "#fdfdfd", align: "left", ...stamp }));
  return id;
}

function draw(frames: FrameNode[], childrenOf: Map<string, NativeNode[]>) {
  const noop = () => undefined;
  render(
    <FrameLayer
      frames={frames}
      childrenOf={childrenOf}
      selected={new Set()}
      zoom={0.05}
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

describe("R2: a wave 2 no-fill frame looks as it did at 33e0759", () => {
  it("each wave 2 frame type with no fill and #fdfdfd text draws on the old dark canvas gray, and its text is unchanged", () => {
    const doc = createCanvasDoc();
    const ids = WAVE2.map((t, i) => loadWave2(doc, t, i));
    const frames = ids.map((id) => getFrame(doc, id)!);
    expect(frames.map((f) => f.background)).toEqual(WAVE2.map(() => null));
    draw(frames, new Map(ids.map((id) => [id, frameChildren(doc, id)])));
    for (const id of ids) {
      expect(screen.getByTestId(`maker-frame-clip-${id}`).style.background, id).toBe(LEGACY_CANVAS);
      expect((frameChildren(doc, id)[0] as { color: string }).color).toBe("#fdfdfd");
    }
  });

  it("new text with no colour on a wave 2 no-fill frame keeps the old off-white default (toolbar and doc op)", () => {
    const doc = createCanvasDoc();
    const id = loadWave2(doc, WAVE2[1]!, 0);
    const a = addText(doc, { frameId: id, text: "Agent", width: 300, height: 60 }, LOCAL);
    const b = insertIntoFrame(doc, getFrame(doc, id)!, "text", LOCAL);
    const kids = frameChildren(doc, id);
    expect(kids.find((n) => n.id === a)).toMatchObject({ color: "#fdfdfd" });
    expect(kids.find((n) => n.id === b)).toMatchObject({ color: "#fdfdfd" });
  });
});

describe("R2: a new frame has an explicit fill, so the canvas and the export draw the same background", () => {
  const exportBg = (f: FrameNode) => /background:(#[0-9a-fA-F]+)/.exec(frameHtml({ frame: f, children: [], fonts: new Map() }))![1];

  it("createFrame with no fill given (agent, storyboard, motion, app paths) stores one", () => {
    const doc = createCanvasDoc();
    for (const makeType of ["motion", "storyboard", "app-screen", "board", "ad"] as const) {
      const id = createFrame(doc, { makeType, width: 640, height: 360, x: 0, y: 0 }, LOCAL);
      expect(getFrame(doc, id)!.background, makeType).toBe("#ffffff");
    }
    // An explicit null (the agent's create_frame passed `background ?? null`) is a new frame too.
    const n = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, background: null }, LOCAL);
    expect(getFrame(doc, n)!.background).toBe("#ffffff");
  });

  it("the New Frame menu's frame draws the same background on the canvas as in its export page", () => {
    const doc = createCanvasDoc();
    const ids = (["motion", "storyboard", "app-screen", "ad"] as const).map((t, i) => {
      const preset = { motion: "motion-wide", storyboard: "sb-wide", "app-screen": "app-iphone", ad: "ad-square" }[t];
      return newFrame(doc, t, preset, { x: i * 4000, y: 0 });
    });
    const frames = ids.map((id) => getFrame(doc, id)!);
    draw(frames, new Map());
    for (const f of frames) {
      const canvas = screen.getByTestId(`maker-frame-clip-${f.id}`).style.background;
      expect(f.background, f.makeType).toMatch(/^#[0-9a-f]{6}$/);
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(exportBg(f)!.slice(i, i + 2), 16));
      expect(canvas, f.makeType).toBe(`rgb(${r}, ${g}, ${b})`);
      expect(exportBg(f)).toBe(f.background);
    }
  });

  it("text added to a new frame reads on its explicit fill (near-black on white)", () => {
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0 }, LOCAL);
    const t = addText(doc, { frameId: id, text: "Hi", width: 300, height: 60 }, LOCAL);
    expect(frameChildren(doc, id).find((n) => n.id === t)).toMatchObject({ color: "#0e0e0e" });
  });
});
