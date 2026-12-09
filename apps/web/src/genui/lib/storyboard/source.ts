/**
 * The storyboard surface's closed OpenUI library (S1; make-types spec section 2, "Generated panels"). Four roots, each
 * one call with positional JSON literals:
 *
 * - `StoryboardStrip(title, frameIds)`: the board's shots as thumbnails, scrub segments sized by `clipLayout`, drag to
 *   reorder, + Add shot / Duplicate.
 * - `BeatSheet(title, presetId, shots)`: a proposed shot list in chat; Make storyboard posts it as a typed message and
 *   the agent runs `make_storyboard` with it. `shots` is the tool's own shot list (caption, shotType, shotCamera, durationS).
 * - `CoverageFlags(title, frameIds)`: what the board lacks or repeats, read from the live shots; each flag shows its shot.
 * - `ShotStillPicker(title, frameId)`: the canvas picks as a grid; Set as still replaces the shot's `sb.still` layer.
 *
 * Pinned (Canvas and pinning), the panel's `targetIds` are the shot frames its source names and its `state` is empty.
 */
import { GENUI_SOURCE_MAX, GENUI_TARGETS_MAX, STORYBOARD_LIMITS, STORYBOARD_MAKER_TOOL_INPUTS, STORYBOARD_PRESET_IDS } from "@stash/schema";
import { z } from "zod";

export const storyboardLibraryId = "storyboard";
export const storyboardVersion = 1;

/** Display text from the model: no control characters, trimmed, not empty. */
const title = z.string().max(120).regex(/^[^\p{Cc}]*$/u).refine((s) => s.trim() === s, "trimmed").pipe(z.string().min(1));
const frameId = z.string().min(1).max(100);
const frameIds = z
  .array(frameId)
  .min(1)
  .max(Math.min(STORYBOARD_LIMITS.maxShots, GENUI_TARGETS_MAX))
  .refine((ids) => new Set(ids).size === ids.length, "each frame once");
const make = STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard;

export const storyboardStripProps = z.strictObject({ title, frameIds });
export const coverageFlagsProps = z.strictObject({ title, frameIds });
export const shotStillPickerProps = z.strictObject({ title, frameId });
/** The make_storyboard input without cover items or text nodes: a beat sheet proposes shots, not media. */
export const beatSheetProps = z.strictObject({
  title,
  presetId: z.enum(STORYBOARD_PRESET_IDS),
  shots: make.shape.shots.refine((shots) => shots.every((s) => s.itemId === undefined && s.text === undefined), "a beat sheet holds captions and shot keys only"),
});

export type StoryboardStripProps = z.infer<typeof storyboardStripProps>;
export type CoverageFlagsProps = z.infer<typeof coverageFlagsProps>;
export type ShotStillPickerProps = z.infer<typeof shotStillPickerProps>;
export type BeatSheetProps = z.infer<typeof beatSheetProps>;

const ROOTS = {
  StoryboardStrip: { keys: ["title", "frameIds"], schema: storyboardStripProps },
  BeatSheet: { keys: ["title", "presetId", "shots"], schema: beatSheetProps },
  CoverageFlags: { keys: ["title", "frameIds"], schema: coverageFlagsProps },
  ShotStillPicker: { keys: ["title", "frameId"], schema: shotStillPickerProps },
} as const;
export type StoryboardRoot = keyof typeof ROOTS;
export const STORYBOARD_ROOTS = Object.keys(ROOTS) as StoryboardRoot[];

export type StoryboardPanel =
  | { root: "StoryboardStrip"; props: StoryboardStripProps }
  | { root: "BeatSheet"; props: BeatSheetProps }
  | { root: "CoverageFlags"; props: CoverageFlagsProps }
  | { root: "ShotStillPicker"; props: ShotStillPickerProps };

/** The checked root and props of a storyboard source, or null. */
export function readStoryboardPanel(source: string): StoryboardPanel | null {
  if (source.length > GENUI_SOURCE_MAX) return null;
  const call = /^\s*root\s*=\s*(StoryboardStrip|BeatSheet|CoverageFlags|ShotStillPicker)\s*\(([\s\S]*)\)\s*$/.exec(source);
  if (!call) return null;
  let args: unknown;
  try {
    args = JSON.parse(`[${call[2]}]`);
  } catch {
    return null;
  }
  const root = call[1] as StoryboardRoot;
  const { keys, schema } = ROOTS[root];
  if (!Array.isArray(args) || args.length !== keys.length) return null;
  const parsed = schema.safeParse(Object.fromEntries(keys.map((k, i) => [k, args[i]])));
  return parsed.success ? ({ root, props: parsed.data } as StoryboardPanel) : null;
}

export function storyboardSource(p: StoryboardPanel): string {
  const props = p.props as Record<string, unknown>;
  return `root = ${p.root}(${ROOTS[p.root].keys.map((k) => JSON.stringify(props[k])).join(", ")})`;
}

/** The re-serialised, checked program, or null. Never pass an unchecked program to the Renderer. */
export function storyboardProgram(source: string): string | null {
  const p = readStoryboardPanel(source);
  return p ? storyboardSource(p) : null;
}

/** The shot frames a panel names, in source order (a pinned panel's `targetIds`). A beat sheet names none. */
export function storyboardFrameIds(p: StoryboardPanel): string[] {
  return p.root === "StoryboardStrip" || p.root === "CoverageFlags" ? [...p.props.frameIds] : p.root === "ShotStillPicker" ? [p.props.frameId] : [];
}
