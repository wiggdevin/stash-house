/** Canvas frames for the decision 7 golden tests; shared with the generator that runs the branch-point code. */
import type { FrameNode, NativeNode } from "@stash/schema";

const placed = { scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, orderIndex: "a0" };
export const frame = (id: string, page: number, top: number, extra: Partial<FrameNode> = {}): FrameNode =>
  ({ ...placed, id, name: id, type: "frame", parentId: null, makeType: "site", presetId: "site-desktop", left: 720, top, width: 1440, height: 900, background: "#F4F1EA", makeId: null, page, ...extra }) as FrameNode;
export const text = (id: string, parentId: string, cx: number, cy: number, fontSize: number, t: string): NativeNode =>
  ({ ...placed, id, name: id, parentId, type: "text", left: cx, top: cy, width: 720, height: 90, text: t, fontFamily: "Inter", fontItemId: null, fontSize, fontWeight: 600, fontStyle: "normal", lineHeight: 1.1, letterSpacing: 0, color: "#151515", align: "left" }) as NativeNode;

/** Frames whose names start with "Anchor": their wrapper ids keep the branch-point naming (fix batch, BLOCK 5). */
export const anchorFrames = () => [
  { frame: frame("pricing", 0, 450, { name: "Anchor pricing" }), children: [text("t1", "pricing", 720, 450, 48, "Pricing")] },
  { frame: frame("faq", 0, 1500, { name: "anchor-faq" }), children: [text("t2", "faq", 720, 1500, 32, "Questions")] },
];
