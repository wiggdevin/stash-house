/**
 * The `direction` generated-UI library, v1 (wave 2 slice 2E). One component: `Direction(title, palette, fontItemId,
 * structure, referenceIds)`, positional JSON literals, the five fields of `DirectionSchema`. The source is data: it is
 * parsed and checked here before it reaches the OpenUI Renderer, and the panel resolves titles, covers and the font
 * from the item ids on its own (nothing visual comes from the source but hexes and the structure name).
 *
 * OpenUI's parser has no `null` literal (a call with one renders nothing), so "no library font" is written as "" in
 * the source and read back as null; the Direction record itself keeps null.
 */
import { DirectionSchema, DIRECTION_REFS_MAX, type Direction } from "@stash/schema";
import { z } from "zod";

export const directionLibraryId = "direction";
export const directionVersion = 1;
/** A direction is drawn from at least two references (inspo.md "User selects 2–5"); the schema allows one. */
export const DIRECTION_REFS_MIN = 2;

const SOURCE_MAX = 2048;
// Display text only, the same character set as the chat library's titles.
const title = z.string().min(1).max(100).regex(/^[\p{L}\p{N}\p{M} .,'’&:!?()/–—·+-]+$/u);
const structure = z.string().min(1).max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

/** The panel's props: DirectionSchema, with a display-safe title, a slug structure and 2–5 references. */
export const directionProps = DirectionSchema.extend({
  title,
  structure,
  referenceIds: DirectionSchema.shape.referenceIds.min(DIRECTION_REFS_MIN).max(DIRECTION_REFS_MAX),
}).refine((d) => new Set(d.referenceIds).size === d.referenceIds.length, { message: "references repeat" });

/** The props the OpenUI component receives: as directionProps, with "" for "no library font". */
export const directionPanelProps = DirectionSchema.extend({
  title,
  structure,
  fontItemId: z.union([z.literal(""), DirectionSchema.shape.fontItemId.unwrap()]),
  referenceIds: DirectionSchema.shape.referenceIds.min(DIRECTION_REFS_MIN).max(DIRECTION_REFS_MAX),
}).refine((d) => new Set(d.referenceIds).size === d.referenceIds.length, { message: "references repeat" });

/** The OpenUI source for a direction. Throws if the record is not a valid panel. */
export function directionSource(d: Direction): string {
  const p = directionProps.parse(d);
  return `root = Direction(${[p.title, p.palette, p.fontItemId ?? "", p.structure, p.referenceIds].map((a) => JSON.stringify(a)).join(", ")})`;
}

/** The checked record behind a source, or null. */
export function parseDirectionSource(source: string): Direction | null {
  if (source.length > SOURCE_MAX) return null;
  const call = /^\s*root\s*=\s*Direction\s*\(([\s\S]*)\)\s*$/.exec(source);
  if (!call) return null;
  let args: unknown;
  try {
    args = JSON.parse(`[${call[1]}]`);
  } catch {
    return null;
  }
  if (!Array.isArray(args) || args.length !== 5) return null;
  const parsed = directionProps.safeParse({ title: args[0], palette: args[1], fontItemId: args[2] === "" ? null : args[2], structure: args[3], referenceIds: args[4] });
  return parsed.success ? parsed.data : null;
}

/**
 * v1 admits one complete root call; a direction is built whole on the server, so nothing streams and a partial source
 * is never shown. Returns the normalised program, or null. Never pass unchecked programs to Renderer.
 */
export function directionProgram(source: string, streaming: boolean): string | null {
  if (streaming) return null;
  const d = parseDirectionSource(source);
  return d ? directionSource(d) : null;
}

/** "editorial-index" → "Editorial index". */
export const structureLabel = (s: string) => {
  const words = s.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};
