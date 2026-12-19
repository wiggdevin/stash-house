import { findFreeCentre, findPlacement, getFrame, LOCAL, pinLivePanel, type OpOrigin } from "@stash/doc";
import type * as Y from "yjs";
import { readStoryboardPanel, storyboardFrameIds, storyboardLibraryId, storyboardSource, storyboardVersion, type StoryboardPanel } from "@/genui/lib/storyboard/source";
import { SHOT_CAPTION_BAND } from "./model";

const heightOf = (p: StoryboardPanel) =>
  p.root === "StoryboardStrip" ? 340 : p.root === "CoverageFlags" ? 360 : p.root === "ShotStillPicker" ? 600 : Math.min(760, 150 + 62 * p.props.shots.length);

export function pinStoryboardPanel(doc: Y.Doc, source: string, opts: { near: { x: number; y: number }; width?: number; origin?: OpOrigin }): { ok: true; id: string } | { ok: false; message: string } {
  const panel = readStoryboardPanel(source);
  if (!panel) return { ok: false, message: "This storyboard panel cannot be pinned." };
  const ids = storyboardFrameIds(panel);
  const frames = ids.map((id) => getFrame(doc, id));
  const bad = frames.findIndex((f) => !f || f.makeType !== "storyboard" || !f.makeId);
  if (bad >= 0) return { ok: false, message: `Shot ${bad + 1} of this panel is not on this canvas.` };
  const shots = frames as NonNullable<(typeof frames)[number]>[];
  if (new Set(shots.map((f) => f.makeId)).size > 1) return { ok: false, message: "This panel names shots of two storyboards." };
  const width = opts.width ?? 400, height = heightOf(panel);
  let at: { x: number; y: number };
  if (shots.length) {
    const tl = findPlacement(doc, { start: { x: Math.min(...shots.map((f) => f.left - f.width / 2)), y: Math.max(...shots.map((f) => f.top + f.height / 2)) + SHOT_CAPTION_BAND }, width, height, direction: "right" });
    at = { x: tl.x + width / 2, y: tl.y + height / 2 };
  } else at = findFreeCentre(doc, { near: opts.near, width, height });
  try {
    return {
      ok: true,
      id: pinLivePanel(doc, { libraryId: storyboardLibraryId, version: storyboardVersion, source: storyboardSource(panel), targetIds: ids, x: at.x, y: at.y, width, height, name: panel.props.title, state: {} }, opts.origin ?? LOCAL),
    };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : "The panel could not be pinned." };
  }
}
