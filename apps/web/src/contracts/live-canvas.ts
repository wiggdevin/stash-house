import { z } from "zod";
import { CANVAS_ID_PATTERN, FRAME_MOTION_MAX_TILES } from "@stash/schema";

export const LIVE_ACTION = "publishLiveCanvas";
export const LIVE_TOOL = "get_live_canvas";
export const LIVE_SELECTION_MAX = 200;
export const LIVE_NODE_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const LIVE_HEARTBEAT_MS = 5_000;
export const LIVE_RETRY_MS = 30_000;
export const LIVE_DOC_SETTLE_MS = 250;
export const LIVE_STALE_MS = 15_000;
export const LIVE_UNAVAILABLE_MS = 60_000;
export const LIVE_WAIT_MAX_MS = 15_000;
export const LIVE_WAIT_ALLOWANCE = 240;
export const LIVE_TASK_MAX = 2_000;
export const LIVE_GOAL_MAX = 2_000;
const COORD_MAX = 10_000_000;
const coord = z.number().finite().min(-COORD_MAX).max(COORD_MAX);
const extent = z.number().finite().positive().max(COORD_MAX);

export const liveViewport = z.strictObject({ x: coord, y: coord, width: extent, height: extent, zoom: z.number().finite().min(0.02).max(8) });
export type LiveViewport = z.infer<typeof liveViewport>;
export const livePublish = z.strictObject({
  action: z.literal(LIVE_ACTION), canvasId: z.string().regex(CANVAS_ID_PATTERN), tabId: z.string().uuid(),
  seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), revision: z.string().regex(/^[a-f0-9]{64}$/),
  selectedIds: z.array(z.string().regex(LIVE_NODE_ID)).max(LIVE_SELECTION_MAX), overflow: z.number().int().min(0).max(1_000_000),
  focused: z.boolean().optional(), visible: z.boolean().optional(), viewport: liveViewport.optional(),
});
export type LivePublish = z.infer<typeof livePublish>;
export type LivePublishReply = { accepted: true; cursor: string };

export const OBSERVER_LIMITS = { readsPerMinute: 600, requestsPerMinute: 1_200, pendingWaits: 32, docReadsPerCanvas: 4 } as const;
export const PIXELS_TOOL = "view_live_selection";
export const PIXEL_LIMITS = { imagesPerMinute: 6, capturesInFlight: 1, deadlineMs: 30_000 } as const;
export const MOTION_TOOL = "view_live_motion";
export const MOTION_LIMITS = { inputMaxBytes: 150 * 1024 * 1024 } as const;
export const FRAME_MOTION_TOOL = "view_live_frame_motion";
export const FRAME_MOTION_LIMITS = { tiles: FRAME_MOTION_MAX_TILES, nodes: 24 } as const;
export const FRAME_MOTION_VIDEO_NOTE = "Video layers are shown as one static frame (poster or opening frame) in every tile; they do not play.";

const SHARED_REFUSALS = {
  no_selection: "Nothing is selected in the active tab.",
  stale_selection: "The selection or view changed since your last get_live_canvas read; read it again.",
  tab_not_live: "That tab is not the owner's active, live tab.",
  busy: "The renderer is busy; try again in a moment.",
} as const;
const NOT_ONE_FRAME = "Select exactly one visible frame, or visible layers of one frame, and nothing else." as const;

export const PIXEL_REFUSALS = {
  ...SHARED_REFUSALS, not_one_frame: NOT_ONE_FRAME,
  stale_revision: "The canvas changed since your last get_live_canvas read; read it again.",
  not_cleared: "Something visible in the frame is not cleared for sharing outside the app.",
  too_large: "The frame is too large to view.", render_failed: "The frame could not be drawn.",
} as const;
export type PixelRefusal = keyof typeof PIXEL_REFUSALS;

export const MOTION_REFUSALS = {
  ...SHARED_REFUSALS,
  not_one_clip: "Select exactly one visible video or GIF, as a layer in a frame or as a card, and nothing else.",
  stale_revision: "The canvas or the clip changed since your last get_live_canvas read; read it again.",
  not_cleared: "The selected clip is not cleared for sharing outside the app.",
  no_local_source: "The selected clip has no local file to sample.",
  too_large: "The clip or its contact sheet is too large to view.",
  sampler_unavailable: "The clip sampler is not available on this server.",
  window_empty: "No frame of the clip falls inside that window.",
  render_failed: "The clip could not be sampled.",
} as const;
export type MotionRefusal = keyof typeof MOTION_REFUSALS;

export const FRAME_MOTION_REFUSALS = {
  ...SHARED_REFUSALS, not_one_frame: NOT_ONE_FRAME,
  not_animated: "The selected frame is not a motion frame with at least one animated layer that can be seen.",
  stale_revision: "The canvas or the frame's sources changed since your last get_live_canvas read; read it again.",
  not_cleared: "Something the frame shows during its animation is not cleared for sharing outside the app.",
  too_large: "The frame is too large, or too narrow, to view as a sheet.",
  window_empty: "No frame of the animation falls inside that window.",
  render_failed: "The frame could not be drawn.",
} as const;
export type FrameMotionRefusal = keyof typeof FRAME_MOTION_REFUSALS;
