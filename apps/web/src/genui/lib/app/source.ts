/**
 * The app surface's OpenUI library source (make-types spec section 3, "Canvas and pinning"; integrator W3 c): one root
 * call, `FlowMap(title, frameIds)`. Pinned, its `targetIds` are the screen frames it names and it has no `state` (v1).
 */
import { GENUI_TARGETS_MAX } from "@stash/schema";
import { z } from "zod";

export const appLibraryId = "app";
export const appVersion = 1;

/** Display text from the model: no control characters, trimmed. */
const title = z.string().min(1).max(100).regex(/^[^\p{Cc}]*$/u).refine((s) => s.trim() === s, "trimmed");

export const flowMapProps = z.strictObject({
  title,
  frameIds: z
    .array(z.string().min(1).max(100))
    .min(1)
    .max(GENUI_TARGETS_MAX)
    .refine((ids) => new Set(ids).size === ids.length, "each screen once"),
});
export type FlowMapProps = z.infer<typeof flowMapProps>;

const SOURCE_MAX = 4096;

/** The checked props of a FlowMap source, or null. One root call with two positional JSON literals. */
export function readFlowMap(source: string): FlowMapProps | null {
  if (source.length > SOURCE_MAX) return null;
  const call = /^\s*root\s*=\s*FlowMap\s*\(([\s\S]*)\)\s*$/.exec(source);
  if (!call) return null;
  let args: unknown;
  try {
    args = JSON.parse(`[${call[1]}]`);
  } catch {
    return null;
  }
  if (!Array.isArray(args) || args.length !== 2) return null;
  const parsed = flowMapProps.safeParse({ title: args[0], frameIds: args[1] });
  return parsed.success ? parsed.data : null;
}

export const flowMapSource = (p: FlowMapProps) => `root = FlowMap(${JSON.stringify(p.title)}, ${JSON.stringify(p.frameIds)})`;

/** The re-serialised, checked program, or null. Never pass an unchecked program to the Renderer. */
export function appProgram(source: string): string | null {
  const p = readFlowMap(source);
  return p ? flowMapSource(p) : null;
}
