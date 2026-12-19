import { applyPalette, frameChildren, getFrame, getLivePanel, isSitePageView, LOCAL, setLivePanelState, type OpOrigin } from "@stash/doc";
import { AGENT_TOOL_INPUTS, FRAME_CHILDREN_MAX, HexSchema } from "@stash/schema";
import type { Doc } from "yjs";
import { z } from "zod";

const briefField = z.string().trim().min(1).max(500);
const canvasIntentSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("apply_palette"), swatches: z.array(HexSchema).min(1).max(12) }),
  z.strictObject({ kind: z.literal("answer"), objective: briefField, audience: briefField }),
]);
export type CanvasActResult = "applied" | "already" | "no-target" | "locked" | "gone" | "invalid" | "full";

function liveTargetFrame(doc: Doc, panelId: string) {
  for (const id of getLivePanel(doc, panelId)?.targetIds ?? []) {
    const f = getFrame(doc, id);
    if (f) return f;
  }
  return null;
}

const sameList = (a: unknown, b: readonly string[]) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

export function actOnLivePanel(doc: Doc, panelId: string, raw: unknown, origin: OpOrigin = LOCAL): CanvasActResult {
  const parsed = canvasIntentSchema.safeParse(raw);
  if (!parsed.success) return "invalid";
  const intent = parsed.data;
  const panel = getLivePanel(doc, panelId);
  if (!panel) return "gone";
  if (panel.locked) return "locked";
  if (intent.kind === "answer") {
    return setLivePanelState(doc, panelId, { objective: intent.objective, audience: intent.audience }, origin) ? "applied" : "already";
  }
  const frame = liveTargetFrame(doc, panelId);
  if (!frame) return "no-target";
  if (frame.locked) return "locked";
  if (isSitePageView(frame)) return "invalid";
  const swatches = intent.swatches.map((h) => h.toLowerCase());
  if (panel.state.appliedTo === frame.id && sameList(panel.state.applied, swatches)) return "already";
  const kids = frameChildren(doc, frame.id);
  const have = new Set(kids.flatMap((n) => (n.type === "swatch" ? [n.hex.toLowerCase()] : [])));
  const added = [...new Set(swatches)].slice(0, 12).filter((h) => !have.has(h)).length;
  if (kids.length + added > FRAME_CHILDREN_MAX) return "full";
  const input = AGENT_TOOL_INPUTS.apply_palette.parse({ frameId: frame.id, swatches, addSwatches: true });
  doc.transact(() => {
    applyPalette(doc, input.frameId, input.swatches ?? swatches, { addSwatches: input.addSwatches }, origin);
    setLivePanelState(doc, panelId, { applied: swatches, appliedTo: frame.id }, origin);
  }, origin);
  return "applied";
}
