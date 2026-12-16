/**
 * Live canvas read (V2 personal Connect): the browser tab publishes its current selection on one canvas, and only
 * that browser owner's enabled canvas MCP pairing reads it with `get_live_canvas`. Read only: a published selection
 * never reaches agent context, frame grants or edit checks. All times are server epoch milliseconds.
 */
import { z } from "zod";
import { CANVAS_ID_PATTERN, FRAME_MOTION_MAX_TILES } from "@stash/schema";

export const LIVE_ACTION = "publishLiveCanvas";
/** The MCP tool name (packages/agent live-mcp.ts LIVE_TOOL_NAME; the live-canvas test calls it by this name). */
export const LIVE_TOOL = "get_live_canvas";
/** Most selected ids one publish carries; the rest, and ids dropped as invalid, are reported as `overflow`. */
export const LIVE_SELECTION_MAX = 200;
/** A selected id as the canvas makes them (UUIDs); 200 of them stay under the 16 KiB Connect cap. */
export const LIVE_NODE_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const LIVE_HEARTBEAT_MS = 5_000;
/** After a refusal the tab retries this rarely, so a pairing made later is picked up without a reselect. */
export const LIVE_RETRY_MS = 30_000;
/** Doc updates closer together than this publish once. */
export const LIVE_DOC_SETTLE_MS = 250;
/** Without a heartbeat for this long a tab is stale; after LIVE_UNAVAILABLE_MS it is gone. */
export const LIVE_STALE_MS = 15_000;
export const LIVE_UNAVAILABLE_MS = 60_000;
/** Longest get_live_canvas wait, and how many waits one pairing may make (apart from its 120 tool calls). */
export const LIVE_WAIT_MAX_MS = 15_000;
export const LIVE_WAIT_ALLOWANCE = 240;
/** Longest owner task on a live pairing, in characters. */
export const LIVE_TASK_MAX = 2_000;
/** Largest viewport coordinate or size, in canvas units (the canvas zooms out to 0.02). */
export const LIVE_COORD_MAX = 10_000_000;

const coord = z.number().finite().min(-LIVE_COORD_MAX).max(LIVE_COORD_MAX);
const extent = z.number().finite().positive().max(LIVE_COORD_MAX);
/** The tab's visible canvas rectangle in canvas units: `x`, `y` are its top-left corner. Numbers only. */
export const liveViewport = z.strictObject({ x: coord, y: coord, width: extent, height: extent, zoom: z.number().finite().min(0.02).max(8) });
export type LiveViewport = z.infer<typeof liveViewport>;

export const livePublish = z.strictObject({
  action: z.literal(LIVE_ACTION),
  canvasId: z.string().regex(CANVAS_ID_PATTERN),
  /** A random UUID made once per mounted canvas. */
  tabId: z.string().uuid(),
  /** Increases on every publish from one tab; an older or repeated one is refused. */
  seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  /** sha256 of `Y.encodeSnapshot(Y.snapshot(doc))`, an opaque equality token. */
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  selectedIds: z.array(z.string().regex(LIVE_NODE_ID)).max(LIVE_SELECTION_MAX),
  overflow: z.number().int().min(0).max(1_000_000),
  focused: z.boolean().optional(),
  visible: z.boolean().optional(),
  viewport: liveViewport.optional(),
});
export type LivePublish = z.infer<typeof livePublish>;
export type LivePublishReply = { accepted: true; cursor: string };

/** Longest shared canvas goal (one per owner and canvas), in characters. */
export const LIVE_GOAL_MAX = 2_000;
/** Read-only observer pairing limits, per pairing and rolling minute, and document reads per canvas at once. */
export const OBSERVER_LIMITS = { readsPerMinute: 600, requestsPerMinute: 1_200, pendingWaits: 32, docReadsPerCanvas: 4 } as const;

/**
 * Observer pixels (2026-12-12): an observer created with `pixels: true` also gets `view_live_selection`, one JPEG of the
 * single frame the owner selected in the active tab. Per pairing and rolling minute at most `imagesPerMinute` accepted
 * calls (joiners count); one observer capture in flight in the whole process; each caller gives up after `deadlineMs`.
 */
export const PIXELS_TOOL = "view_live_selection";
export const PIXEL_LIMITS = { imagesPerMinute: 6, capturesInFlight: 1, deadlineMs: 30_000 } as const;
/** Typed refusals: no image, and only this fixed text (never a title, path or renderer message). */
export const PIXEL_REFUSALS = {
  no_selection: "Nothing is selected in the active tab.",
  not_one_frame: "Select exactly one visible frame, or visible layers of one frame, and nothing else.",
  stale_revision: "The canvas changed since your last get_live_canvas read; read it again.",
  stale_selection: "The selection or view changed since your last get_live_canvas read; read it again.",
  tab_not_live: "That tab is not the owner's active, live tab.",
  not_cleared: "Something visible in the frame is not cleared for sharing outside the app.",
  too_large: "The frame is too large to view.",
  busy: "The renderer is busy; try again in a moment.",
  render_failed: "The frame could not be drawn.",
} as const;
export type PixelRefusal = keyof typeof PIXEL_REFUSALS;

/**
 * Observer motion (2026-12-12): an observer created with `pixels: true, motion: true` also gets `view_live_motion`, a
 * timed contact sheet of the source clip behind the one selected video or GIF in the active tab. It shares the pictures
 * budget (PIXEL_LIMITS: per pairing and rolling minute, one capture slot in the process, the deadline) with
 * view_live_selection. A source file over `inputMaxBytes` is refused before it is hashed or sampled.
 */
export const MOTION_TOOL = "view_live_motion";
export const MOTION_LIMITS = { inputMaxBytes: 150 * 1024 * 1024 } as const;
/** Typed refusals: no image, and only this fixed text (never a title, path or sampler message). */
export const MOTION_REFUSALS = {
  no_selection: "Nothing is selected in the active tab.",
  not_one_clip: "Select exactly one visible video or GIF, as a layer in a frame or as a card, and nothing else.",
  stale_revision: "The canvas or the clip changed since your last get_live_canvas read; read it again.",
  stale_selection: "The selection or view changed since your last get_live_canvas read; read it again.",
  tab_not_live: "That tab is not the owner's active, live tab.",
  not_cleared: "The selected clip is not cleared for sharing outside the app.",
  no_local_source: "The selected clip has no local file to sample.",
  too_large: "The clip or its contact sheet is too large to view.",
  busy: "The renderer is busy; try again in a moment.",
  sampler_unavailable: "The clip sampler is not available on this server.",
  window_empty: "No frame of the clip falls inside that window.",
  render_failed: "The clip could not be sampled.",
} as const;
export type MotionRefusal = keyof typeof MOTION_REFUSALS;

/**
 * Rendered frame motion (2026-12-13): the same observer (`pixels: true, motion: true`) also gets
 * `view_live_frame_motion`, one contact sheet of the one selected motion frame drawn at up to `tiles` times of its own
 * timeline, with the numeric pose of up to `nodes` animated layers at each. It shares the pictures budget with both
 * other view tools.
 */
export const FRAME_MOTION_TOOL = "view_live_frame_motion";
export const FRAME_MOTION_LIMITS = { tiles: FRAME_MOTION_MAX_TILES, nodes: 24 } as const;
/** In the metadata when the frame has video layers. */
export const FRAME_MOTION_VIDEO_NOTE = "Video layers are shown as one static frame (poster or opening frame) in every tile; they do not play.";
/** Typed refusals: no image, and only this fixed text (never a title, path or renderer message). */
export const FRAME_MOTION_REFUSALS = {
  no_selection: "Nothing is selected in the active tab.",
  not_one_frame: "Select exactly one visible frame, or visible layers of one frame, and nothing else.",
  not_animated: "The selected frame is not a motion frame with at least one animated layer that can be seen.",
  stale_revision: "The canvas or the frame's sources changed since your last get_live_canvas read; read it again.",
  stale_selection: "The selection or view changed since your last get_live_canvas read; read it again.",
  tab_not_live: "That tab is not the owner's active, live tab.",
  not_cleared: "Something the frame shows during its animation is not cleared for sharing outside the app.",
  too_large: "The frame is too large, or too narrow, to view as a sheet.",
  busy: "The renderer is busy; try again in a moment.",
  window_empty: "No frame of the animation falls inside that window.",
  render_failed: "The frame could not be drawn.",
} as const;
export type FrameMotionRefusal = keyof typeof FRAME_MOTION_REFUSALS;
