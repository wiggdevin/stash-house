/**
 * Pin a storyboard generated panel (S1; make-types spec section 2, "Canvas and pinning"). Its `targetIds` are the shot
 * frames its source names, fixed from now on, and its `state` is empty in v1. Every named frame must be a storyboard
 * shot on this canvas, all of one board. A strip, coverage or still panel sits under the shots it names; a beat sheet
 * names none and sits at the free spot nearest the view centre. One LOCAL write.
 */
import { findFreeCentre, findPlacement, getFrame, LOCAL, pinLivePanel, type OpOrigin } from "@stash/doc";
import type * as Y from "yjs";
import { SHOT_CAPTION_BAND } from "./model";
import { readStoryboardPanel, storyboardFrameIds, storyboardLibraryId, storyboardSource, storyboardVersion, type StoryboardPanel } from "@/genui/lib/storyboard/source";

/** Below the shots' caption band, so the cards are never under the panel (3z BLOCK 2). */
const GAP = SHOT_CAPTION_BAND;
export const STORYBOARD_PANEL_WIDTH = 400;

/** World height per root: close to each panel's own height at 400 wide; a longer panel scrolls inside its card. */
export function storyboardPanelHeight(p: StoryboardPanel): number {
  if (p.root === "StoryboardStrip") return 340;
  if (p.root === "CoverageFlags") return 360;
  if (p.root === "ShotStillPicker") return 600;
  return Math.min(760, 150 + 62 * p.props.shots.length);
}

export type PinStoryboardResult = { ok: true; id: string } | { ok: false; message: string };

/** `near`: the view centre (where a beat sheet goes). `width`: 360 on a phone, so the panel fits a 390 screen at 100%. */
export function pinStoryboardPanel(doc: Y.Doc, source: string, opts: { near: { x: number; y: number }; width?: number; origin?: OpOrigin }): PinStoryboardResult {
  const panel = readStoryboardPanel(source);
  if (!panel) return { ok: false, message: "This storyboard panel cannot be pinned." };
  const ids = storyboardFrameIds(panel);
  const frames = ids.map((id) => getFrame(doc, id));
  const bad = frames.findIndex((f) => !f || f.makeType !== "storyboard" || !f.makeId);
  if (bad >= 0) return { ok: false, message: `Shot ${bad + 1} of this panel is not on this canvas.` };
  const shots = frames as NonNullable<(typeof frames)[number]>[];
  if (new Set(shots.map((f) => f.makeId)).size > 1) return { ok: false, message: "This panel names shots of two storyboards." };
  const width = opts.width ?? STORYBOARD_PANEL_WIDTH;
  const height = storyboardPanelHeight(panel);
  let at: { x: number; y: number };
  if (shots.length) {
    const left = Math.min(...shots.map((f) => f.left - f.width / 2));
    const bottom = Math.max(...shots.map((f) => f.top + f.height / 2));
    const tl = findPlacement(doc, { start: { x: left, y: bottom + GAP }, width, height, direction: "right" });
    at = { x: tl.x + width / 2, y: tl.y + height / 2 };
  } else at = findFreeCentre(doc, { near: opts.near, width, height });
  try {
    const id = pinLivePanel(
      doc,
      { libraryId: storyboardLibraryId, version: storyboardVersion, source: storyboardSource(panel), targetIds: ids, x: at.x, y: at.y, width, height, name: panel.props.title, state: {} },
      opts.origin ?? LOCAL,
    );
    return { ok: true, id };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : "The panel could not be pinned." };
  }
}
