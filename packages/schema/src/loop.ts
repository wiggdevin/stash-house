import { z } from "zod";
import { AgentModelSchema, type AgentModel, type ChatEvent } from "./agent";
import type { AgentToolName } from "./telemetry";
import { nodeId, trimStr } from "./maker/shared";

export const LOOP_SEATS_MAX = 3;
export const LOOP_ROUNDS_MAX = 3;
export const LOOP_BRIEF_MAX = 4000;
export const LOOP_NOTE_MAX = 400;
export const LOOP_LAST_REPLY_MAX = 600;
export const LOOP_BUSY_MESSAGE = "A design loop is running on this canvas.";

const seatNum = z.number().int().min(1).max(4);
const roundNum = z.number().int().min(1).max(LOOP_ROUNDS_MAX);
const laneCoord = z.number().finite().min(-1e6).max(1e6);

export const LoopRequestSchema = z.strictObject({
  canvasId: z.string().min(1).max(128), brief: trimStr(LOOP_BRIEF_MAX),
  seats: z.array(z.strictObject({ model: AgentModelSchema })).min(2).max(4), rounds: roundNum,
});
export type LoopRequest = z.infer<typeof LoopRequestSchema>;

export const SEAT_RUN_TOOLS: readonly AgentToolName[] = [
  "search_library", "get_item", "list_boards", "get_board", "get_canvas", "get_card", "get_reference", "get_canvas_history",
  "get_design_skill", "view_items", "view_frame", "build_site", "read_site", "change_site", "edit_site", "rebuild_site_section", "report_friction",
];
export const SEAT_WRITE_TOOLS: readonly AgentToolName[] = ["build_site", "change_site", "edit_site", "rebuild_site_section"];

export const LoopSeatSettingSchema = z.strictObject({
  loopId: z.string().regex(/^l_[0-9a-f]{32}$/), seat: seatNum, round: roundNum,
  lane: z.strictObject({ x: laneCoord, y: laneCoord }),
});
export type LoopSeatSetting = z.infer<typeof LoopSeatSettingSchema>;
export interface LoopPeer { seat: number; model: AgentModel; frameIds: string[]; lastReply: string; }

export const LoopNoteRowSchema = z.strictObject({
  round: roundNum, seat: seatNum, model: AgentModelSchema,
  note: z.string().min(1).max(LOOP_NOTE_MAX), frameIds: z.array(nodeId).max(8),
});
export type LoopNoteRow = z.infer<typeof LoopNoteRowSchema>;

export type LoopErrorCode = "busy" | "bad_input" | "not_found" | "agent_error" | "spawn_failed" | "stopped";
export type LoopStatus = "complete" | "partial" | "stopped";
export type LoopEvent =
  | { type: "loop_start"; loopId: string; canvasId: string; seats: { seat: number; model: AgentModel }[]; rounds: number }
  | { type: "seat_start"; seat: number; model: AgentModel; round: number; conversationId: string }
  | (ChatEvent & { seat: number; round: number })
  | { type: "seat_done"; seat: number; round: number; ok: boolean; frameIds: string[] }
  | { type: "round_done"; round: number; notesCardId?: string | null }
  | { type: "loop_done"; loopId: string; status: LoopStatus; notesCardId: string | null }
  | { type: "error"; code: LoopErrorCode; message: string };
