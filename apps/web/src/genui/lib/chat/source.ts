import { HexSchema } from "@stash/schema";
import { z } from "zod";
import { formatRootCall, parseRootCall } from "../source-util";
import { adLibraryId, adProgram, adVersion } from "../ad/source";
import { appLibraryId, appProgram, appVersion } from "../app/source";
import { campaignLibraryId, campaignProgram, campaignVersion } from "../campaign/source";
import { directionLibraryId, directionProgram, directionVersion } from "../direction/source";
import { motionLibraryId, motionProgram, motionVersion } from "../motion/source";
import { storyboardLibraryId, storyboardProgram, storyboardVersion } from "../storyboard/source";

export const chatLibraryId = "chat", chatVersion = 1;
const title = z.string().min(1).max(100).regex(/^[\p{L}\p{N}\p{M} .,'’&:!?()/–—-]+$/u);
export const swatches = z.array(HexSchema).min(1).max(12);
export const paletteProps = z.strictObject({ title, swatches });
export const campaignProps = z.strictObject({ title });
export const itemGridProps = z.strictObject({ itemIds: z.array(z.string().regex(/^[A-Za-z0-9_:.-]{1,200}$/)).min(1).max(24) });

const CHAT_ROOTS = {
  Palette: { keys: ["title", "swatches"], schema: paletteProps },
  CampaignBriefForm: { keys: ["title"], schema: campaignProps },
  ItemGrid: { keys: ["itemIds"], schema: itemGridProps },
} as const;

export function chatProgram(source: string, streaming: boolean): string | null {
  const c = parseRootCall(source, "Palette|CampaignBriefForm|CampaignBrief|ItemGrid", 2048);
  if (c) {
    const root = (c.root === "CampaignBrief" ? "CampaignBriefForm" : c.root) as keyof typeof CHAT_ROOTS;
    const { keys, schema } = CHAT_ROOTS[root];
    if (c.args.length !== keys.length || !schema.safeParse(Object.fromEntries(keys.map((k, i) => [k, c.args[i]]))).success) return null;
    return formatRootCall(root, c.args);
  }
  if (!streaming) return null;
  const prefix = /^\s*root\s*=\s*Palette\s*\(\s*"([^"\\]{1,100})"\s*,\s*\[([\s"#\da-fA-F,]*)\]?\s*$/.exec(source);
  if (!prefix || !title.safeParse(prefix[1]).success) return null;
  const colors = [...prefix[2]!.matchAll(/"(#[a-f\d]{6}(?:[a-f\d]{2})?)"/gi)].map((m) => m[1]);
  return swatches.safeParse(colors).success ? formatRootCall("Palette", [prefix[1], colors]) : null;
}

export type PanelLibrary = typeof chatLibraryId | typeof adLibraryId | typeof directionLibraryId | typeof campaignLibraryId | typeof appLibraryId | typeof motionLibraryId | typeof storyboardLibraryId;
const GATES: Record<PanelLibrary, [number, (s: string, streaming: boolean) => string | null]> = {
  [chatLibraryId]: [chatVersion, chatProgram],
  [adLibraryId]: [adVersion, (s, st) => (st ? null : adProgram(s))],
  [directionLibraryId]: [directionVersion, directionProgram],
  [campaignLibraryId]: [campaignVersion, (s, st) => (st ? null : campaignProgram(s))],
  [appLibraryId]: [appVersion, (s, st) => (st ? null : appProgram(s))],
  [motionLibraryId]: [motionVersion, (s, st) => (st ? null : motionProgram(s))],
  [storyboardLibraryId]: [storyboardVersion, (s, st) => (st ? null : storyboardProgram(s))],
};

export function panelProgram(p: { libraryId: string; version: number; source: string }, streaming: boolean): { library: PanelLibrary; program: string } | null {
  const gate = GATES[p.libraryId as PanelLibrary];
  if (!gate || gate[0] !== p.version) return null;
  const program = gate[1](p.source, streaming);
  return program ? { library: p.libraryId as PanelLibrary, program } : null;
}
