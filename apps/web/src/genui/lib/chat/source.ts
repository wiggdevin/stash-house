import { HexSchema } from "@stash/schema";
import { z } from "zod";
import { adLibraryId, adProgram, adVersion } from "../ad/source";
import { campaignLibraryId, campaignProgram, campaignVersion } from "../campaign/source";
import { appLibraryId, appProgram, appVersion } from "../app/source";
import { directionLibraryId, directionProgram, directionVersion } from "../direction/source";
import { motionLibraryId, motionProgram, motionVersion } from "../motion/source";
import { storyboardLibraryId, storyboardProgram, storyboardVersion } from "../storyboard/source";

export const chatLibraryId = "chat";
export const chatVersion = 1;
// A title is plain display text, bounded before it can enter the OpenUI parser.
const title = z.string().min(1).max(100).regex(/^[\p{L}\p{N}\p{M} .,'’&:!?()/–—-]+$/u);
export const swatches = z.array(HexSchema).min(1).max(12);
export const paletteProps = z.strictObject({ title, swatches });
export const campaignProps = z.strictObject({ title });
/** Item ids only: title and cover come from GET /api/items/:id, never from the panel source. */
export const itemGridProps = z.strictObject({ itemIds: z.array(z.string().regex(/^[A-Za-z0-9_:.-]{1,200}$/)).min(1).max(24) });

// CampaignBriefForm (objective and audience) was named CampaignBrief before slice 2x; old stored sources still parse.
const ARITY = { Palette: 2, CampaignBriefForm: 1, ItemGrid: 1 } as const;
type Root = keyof typeof ARITY;
const propsOf = (root: Root, args: unknown[]) =>
  root === "Palette"
    ? paletteProps.safeParse({ title: args[0], swatches: args[1] })
    : root === "CampaignBriefForm"
      ? campaignProps.safeParse({ title: args[0] })
      : itemGridProps.safeParse({ itemIds: args[0] });

/**
 * v1 accepts one root call with positional JSON literals: Palette(title, swatches), CampaignBriefForm(title) (old name
 * CampaignBrief, written back as CampaignBriefForm) or
 * ItemGrid(itemIds) (slice 2G). Never pass unchecked programs to Renderer. ItemGrid has no streaming preview: a
 * half-typed id could name another item, so it shows once the call is complete.
 */
export function chatProgram(source: string, streaming: boolean): string | null {
  if (source.length > 2048) return null;
  const call = /^\s*root\s*=\s*(Palette|CampaignBriefForm|CampaignBrief|ItemGrid)\s*\(([\s\S]*)\)\s*$/.exec(source);
  if (call) {
    let args: unknown;
    try {
      args = JSON.parse(`[${call[2]}]`);
    } catch {
      return null;
    }
    const root = (call[1] === "CampaignBrief" ? "CampaignBriefForm" : call[1]) as Root;
    if (!Array.isArray(args) || args.length !== ARITY[root]) return null;
    if (!propsOf(root, args).success) return null;
    return `root = ${root}(${args.map((arg) => JSON.stringify(arg)).join(", ")})`;
  }

  // Preview only completed literals as they arrive. Incomplete model syntax is never evaluated.
  if (!streaming) return null;
  const prefix = /^\s*root\s*=\s*Palette\s*\(\s*"([^"\\]{1,100})"\s*,\s*\[([\s"#\da-fA-F,]*)\]?\s*$/.exec(source);
  if (!prefix || !title.safeParse(prefix[1]).success) return null;
  const colors = [...prefix[2]!.matchAll(/"(#[a-f\d]{6}(?:[a-f\d]{2})?)"/gi)].map((m) => m[1]);
  if (!swatches.safeParse(colors).success) return null;
  return `root = Palette(${JSON.stringify(prefix[1])}, ${JSON.stringify(colors)})`;
}

/** The generated-panel libraries a chat turn may show and a canvas may pin (slice 2x; storyboard, app and motion W3). The tray is not one of them. */
export type PanelLibrary = typeof chatLibraryId | typeof adLibraryId | typeof directionLibraryId | typeof campaignLibraryId | typeof appLibraryId | typeof motionLibraryId | typeof storyboardLibraryId;

/**
 * The one gate for a stored or streamed panel: `{libraryId, version, source}` → the library and its checked program,
 * or null. The chat block and a pinned canvas panel both render only what this returns. An ad sheet, a direction and a
 * campaign brief are written whole, so they never preview while streaming (a direction previews completed parts). A flow
 * map, a motion audition and a storyboard panel name frames: a half-typed id could name another frame, so they never
 * preview either.
 */
export function panelProgram(
  p: { libraryId: string; version: number; source: string },
  streaming: boolean,
): { library: PanelLibrary; program: string } | null {
  const checked =
    p.libraryId === chatLibraryId && p.version === chatVersion
      ? chatProgram(p.source, streaming)
      : p.libraryId === adLibraryId && p.version === adVersion
        ? streaming
          ? null
          : adProgram(p.source)
        : p.libraryId === directionLibraryId && p.version === directionVersion
          ? directionProgram(p.source, streaming)
          : p.libraryId === campaignLibraryId && p.version === campaignVersion && !streaming
            ? campaignProgram(p.source)
            : p.libraryId === appLibraryId && p.version === appVersion && !streaming
              ? appProgram(p.source)
              : p.libraryId === motionLibraryId && p.version === motionVersion && !streaming
                ? motionProgram(p.source)
                : p.libraryId === storyboardLibraryId && p.version === storyboardVersion && !streaming
                  ? storyboardProgram(p.source)
                  : null;
  return checked ? { library: p.libraryId as PanelLibrary, program: checked } : null;
}
