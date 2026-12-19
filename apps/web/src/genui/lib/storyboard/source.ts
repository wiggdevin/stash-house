import { GENUI_SOURCE_MAX, GENUI_TARGETS_MAX, STORYBOARD_LIMITS, STORYBOARD_MAKER_TOOL_INPUTS, STORYBOARD_PRESET_IDS } from "@stash/schema";
import { z } from "zod";
import { formatRootCall, parseRootCall, plainText, uniqueIds } from "../source-util";

export const storyboardLibraryId = "storyboard", storyboardVersion = 1;
const title = plainText(120, 1), frameId = z.string().min(1).max(100), frameIds = uniqueIds(Math.min(STORYBOARD_LIMITS.maxShots, GENUI_TARGETS_MAX));

export const storyboardStripProps = z.strictObject({ title, frameIds });
export const coverageFlagsProps = z.strictObject({ title, frameIds });
export const shotStillPickerProps = z.strictObject({ title, frameId });
export const beatSheetProps = z.strictObject({
  title, presetId: z.enum(STORYBOARD_PRESET_IDS),
  shots: STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard.shape.shots.refine((s) => s.every((x) => x.itemId === undefined && x.text === undefined), "a beat sheet holds captions and shot keys only"),
});

const ROOTS = {
  StoryboardStrip: { keys: ["title", "frameIds"], schema: storyboardStripProps },
  BeatSheet: { keys: ["title", "presetId", "shots"], schema: beatSheetProps },
  CoverageFlags: { keys: ["title", "frameIds"], schema: coverageFlagsProps },
  ShotStillPicker: { keys: ["title", "frameId"], schema: shotStillPickerProps },
} as const;

export type StoryboardPanel = { [K in keyof typeof ROOTS]: { root: K; props: z.infer<(typeof ROOTS)[K]["schema"]> } }[keyof typeof ROOTS];

export function readStoryboardPanel(source: string): StoryboardPanel | null {
  const c = parseRootCall(source, Object.keys(ROOTS).join("|"), GENUI_SOURCE_MAX);
  if (!c) return null;
  const root = c.root as keyof typeof ROOTS, { keys, schema } = ROOTS[root];
  if (c.args.length !== keys.length) return null;
  const parsed = schema.safeParse(Object.fromEntries(keys.map((k, i) => [k, c.args[i]])));
  return parsed.success ? ({ root, props: parsed.data } as StoryboardPanel) : null;
}

export const storyboardSource = (p: StoryboardPanel) => formatRootCall(p.root, ROOTS[p.root].keys.map((k) => (p.props as Record<string, unknown>)[k]));
export const storyboardProgram = (source: string) => { const p = readStoryboardPanel(source); return p ? storyboardSource(p) : null; };
export const storyboardFrameIds = (p: StoryboardPanel) =>
  p.root === "StoryboardStrip" || p.root === "CoverageFlags" ? [...p.props.frameIds] : p.root === "ShotStillPicker" ? [p.props.frameId] : [];
