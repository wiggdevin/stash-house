import { DirectionSchema, DIRECTION_REFS_MAX, type Direction } from "@stash/schema";
import { z } from "zod";
import { formatRootCall, parseRootCall } from "../source-util";

export const directionLibraryId = "direction", directionVersion = 1, DIRECTION_REFS_MIN = 2;
const title = z.string().min(1).max(100).regex(/^[\p{L}\p{N}\p{M} .,'’&:!?()/–—·+-]+$/u);
const structure = z.string().min(1).max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const referenceIds = DirectionSchema.shape.referenceIds.min(DIRECTION_REFS_MIN).max(DIRECTION_REFS_MAX);
const uniqueRefs = (d: { referenceIds: readonly string[] }) => new Set(d.referenceIds).size === d.referenceIds.length;

export const directionProps = DirectionSchema.extend({ title, structure, referenceIds }).refine(uniqueRefs, { message: "references repeat" });
export const directionPanelProps = DirectionSchema.extend({ title, structure, fontItemId: z.union([z.literal(""), DirectionSchema.shape.fontItemId.unwrap()]), referenceIds }).refine(uniqueRefs, { message: "references repeat" });

export function directionSource(d: Direction): string {
  const p = directionProps.parse(d);
  return formatRootCall("Direction", [p.title, p.palette, p.fontItemId ?? "", p.structure, p.referenceIds]);
}

export function parseDirectionSource(source: string): Direction | null {
  const c = parseRootCall(source, "Direction", 2048);
  if (!c || c.args.length !== 5) return null;
  const parsed = directionProps.safeParse({ title: c.args[0], palette: c.args[1], fontItemId: c.args[2] === "" ? null : c.args[2], structure: c.args[3], referenceIds: c.args[4] });
  return parsed.success ? parsed.data : null;
}

export const directionProgram = (source: string, streaming: boolean) => { if (streaming) return null; const d = parseDirectionSource(source); return d ? directionSource(d) : null; };
export const structureLabel = (s: string) => { const w = s.replace(/-/g, " "); return w.charAt(0).toUpperCase() + w.slice(1); };
