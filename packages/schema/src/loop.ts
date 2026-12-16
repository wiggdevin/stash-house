/**
 * Design loop (Spec 2B): seats of different chat models build and revise site frames on one canvas, in rounds. The
 * request, the seat setting the runner gives the stash MCP server (STASH_AGENT_SEAT), the seat tool set and the
 * NDJSON events of POST /api/agent/loop.
 */
import { z } from "zod";
import { AgentModelSchema, type AgentModel, type ChatEvent } from "./agent";
import type { AgentToolName } from "./telemetry";

/** Up to three seats (fix batch 1, Part C). The request schema accepts 2 to 4 so more than this gets its own clear 400. */
export const LOOP_SEATS_MAX = 3;
export const LOOP_ROUNDS_MAX = 3;
export const LOOP_BRIEF_MAX = 4000;
export const LOOP_NOTE_MAX = 400;
export const LOOP_LAST_REPLY_MAX = 600;
/** The message of the 409 a broad chat or a fenced run gets while a loop holds the canvas. */
export const LOOP_BUSY_MESSAGE = "A design loop is running on this canvas.";

export const LoopRequestSchema = z.strictObject({
  canvasId: z.string().min(1).max(128),
  brief: z.string().trim().min(1).max(LOOP_BRIEF_MAX),
  seats: z.array(z.strictObject({ model: AgentModelSchema })).min(2).max(4),
  rounds: z.number().int().min(1).max(LOOP_ROUNDS_MAX),
});
export type LoopRequest = z.infer<typeof LoopRequestSchema>;

/**
 * A seat's whole tool set: reads, site builds and site edits. No selection, no generation or spend, no remove, no
 * frame or card write, no duplicate_site (it would copy a peer's site). report_friction writes telemetry, not the
 * canvas, so it takes no write turn.
 */
export const SEAT_RUN_TOOLS: readonly AgentToolName[] = [
  "search_library", "get_item", "list_boards", "get_board", "get_canvas", "get_card", "get_reference", "get_canvas_history",
  "view_items", "view_frame", "build_site", "read_site", "change_site", "edit_site", "rebuild_site_section",
  "report_friction",
];
/** The seat tools that write: each runs under the loop's per-canvas write lock (web process). */
export const SEAT_WRITE_TOOLS: readonly AgentToolName[] = ["build_site", "change_site", "edit_site", "rebuild_site_section"];

/** STASH_AGENT_SEAT: who the seat is and where its new frames land (the lane centre), as data. */
export const LoopSeatSettingSchema = z.strictObject({
  loopId: z.string().regex(/^l_[0-9a-f]{32}$/),
  seat: z.number().int().min(1).max(4),
  round: z.number().int().min(1).max(LOOP_ROUNDS_MAX),
  lane: z.strictObject({ x: z.number().finite().min(-1e6).max(1e6), y: z.number().finite().min(-1e6).max(1e6) }),
});
export type LoopSeatSetting = z.infer<typeof LoopSeatSettingSchema>;

/** Round 2 and later: what each other seat made, untrusted data. */
export interface LoopPeer {
  seat: number;
  model: AgentModel;
  frameIds: string[];
  lastReply: string;
}

/** One row of the loop's notes card, written by the runner (never a seat). */
export const LoopNoteRowSchema = z.strictObject({
  round: z.number().int().min(1).max(LOOP_ROUNDS_MAX),
  seat: z.number().int().min(1).max(4),
  model: AgentModelSchema,
  note: z.string().min(1).max(LOOP_NOTE_MAX),
  frameIds: z.array(z.string().min(1).max(100)).max(8),
});
export type LoopNoteRow = z.infer<typeof LoopNoteRowSchema>;

export type LoopErrorCode = "busy" | "bad_input" | "not_found" | "agent_error" | "spawn_failed" | "stopped";
export type LoopStatus = "complete" | "partial" | "stopped";
export type LoopEvent =
  | { type: "loop_start"; loopId: string; canvasId: string; seats: { seat: number; model: AgentModel }[]; rounds: number }
  | { type: "seat_start"; seat: number; model: AgentModel; round: number; conversationId: string }
  | (ChatEvent & { seat: number; round: number })
  | { type: "seat_done"; seat: number; round: number; ok: boolean; frameIds: string[] }
  /** `notesCardId`: the loop's notes card once a note row was written, so a screen can show it after each round. */
  | { type: "round_done"; round: number; notesCardId?: string | null }
  | { type: "loop_done"; loopId: string; status: LoopStatus; notesCardId: string | null }
  | { type: "error"; code: LoopErrorCode; message: string };
