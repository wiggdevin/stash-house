import { AdTemplateIdSchema, type AdTemplateId } from "@stash/schema";
import { z } from "zod";

/** The ad surface's closed OpenUI library (slice 2B). Stored with every sheet so an old reader can refuse a new one. */
export const adLibraryId = "ad";
export const adVersion = 1;

/** Ad copy is plain display text: no control characters, bounded before it can enter the OpenUI parser. */
const headline = z.string().max(200).regex(/^[^\p{Cc}]+$/u).refine((s) => s.trim() === s && s.length > 0, "trimmed, non-empty");
const templates = z
  .array(AdTemplateIdSchema)
  .length(3)
  .refine((t) => new Set(t).size === t.length, "three different templates");
export const contactSheetProps = z.strictObject({ headline, templates });
export type ContactSheetProps = z.infer<typeof contactSheetProps>;

/**
 * v1 accepts one root call with positional JSON literals: `root = AdContactSheet("Headline", ["overlay", "split",
 * "poster"])`. It returns the re-serialised program, or null. The frame a sheet is for is never in the source: the
 * host binds it when the sheet is made. Never pass an unchecked program to the Renderer.
 */
export function adProgram(source: string): string | null {
  const props = readAdSheet(source);
  return props ? adSheetSource(props.headline, props.templates) : null;
}

/** The checked props of a sheet's source, or null (the same gate as `adProgram`). */
export function readAdSheet(source: string): ContactSheetProps | null {
  if (source.length > 1024) return null;
  const call = /^\s*root\s*=\s*AdContactSheet\s*\(([\s\S]*)\)\s*$/.exec(source);
  if (!call) return null;
  let args: unknown;
  try {
    args = JSON.parse(`[${call[1]}]`);
  } catch {
    return null;
  }
  if (!Array.isArray(args) || args.length !== 2) return null;
  const parsed = contactSheetProps.safeParse({ headline: args[0], templates: args[1] });
  return parsed.success ? parsed.data : null;
}

/** The program for one sheet (the host writes it; `adProgram` still gates it before render). */
export function adSheetSource(headline: string, templates: readonly AdTemplateId[]): string {
  return `root = AdContactSheet(${JSON.stringify(headline)}, ${JSON.stringify(templates)})`;
}
