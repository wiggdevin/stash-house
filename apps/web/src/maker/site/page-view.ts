import { frameAt, isSitePageView } from "@stash/doc";
import { WORLD_LIMIT, type FrameNode } from "@stash/schema";
import type * as Y from "yjs";

export const VIEW_DROP_OFFSET = 240;

export function frameDropTarget(doc: Y.Doc, at: { x: number; y: number }): { frame: FrameNode; at: { x: number; y: number } } | { beside: { x: number; y: number } } | null {
  const frame = frameAt(doc, at.x, at.y);
  if (!frame) return null;
  if (!isSitePageView(frame)) return { frame, at };
  const right = frame.left + frame.width / 2 + VIEW_DROP_OFFSET;
  return { beside: { x: right + VIEW_DROP_OFFSET <= WORLD_LIMIT ? right : frame.left - frame.width / 2 - VIEW_DROP_OFFSET, y: at.y } };
}
