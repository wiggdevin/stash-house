/**
 * Page-view frames on the canvas (S3a-2a). A page view is a site frame with a `sitePage`: it draws one page of a site
 * make another frame owns and is presentation only (no layers, no make of its own, no edit authority).
 */
import { frameAt, isSitePageView } from "@stash/doc";
import { WORLD_LIMIT, type FrameNode } from "@stash/schema";
import type * as Y from "yjs";

/** World units from a page view's right edge to the centre of an item dropped onto it. */
export const VIEW_DROP_OFFSET = 240;

/**
 * Where a drop at a world point goes: into the unlocked frame under it; beside a page view under it (S3a-2a decision 8:
 * a view takes no layers, and the item is never lost); or null (the canvas at the point).
 */
export function frameDropTarget(doc: Y.Doc, at: { x: number; y: number }): { frame: FrameNode; at: { x: number; y: number } } | { beside: { x: number; y: number } } | null {
  const frame = frameAt(doc, at.x, at.y);
  if (!frame) return null;
  if (isSitePageView(frame)) {
    // Right of the view; left of it when that would leave the world (fix batch W5). A frame is at most WORLD_LIMIT
    // wide, so one side always has room.
    const right = frame.left + frame.width / 2 + VIEW_DROP_OFFSET;
    const x = right + VIEW_DROP_OFFSET <= WORLD_LIMIT ? right : frame.left - frame.width / 2 - VIEW_DROP_OFFSET;
    return { beside: { x, y: at.y } };
  }
  return { frame, at };
}
