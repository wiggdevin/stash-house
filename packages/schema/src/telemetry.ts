import { z } from "zod";
import * as base from "./agent";

export const frictionInstructions = "When something is difficult, impossible or needs a workaround, call report_friction once for it with an idea to improve the app for the next agent, then carry on. Omit prompts, images and secrets.";
const field = (max: number) => z.string().max(max).trim().min(1);
export const ReportSchema = z.strictObject({
  kind: z.enum(["blocked", "difficult", "workaround", "bug", "idea"]),
  feature: field(80), what: field(600), idea: field(600),
  severity: z.enum(["low", "medium", "high"]).optional(),
});
export type FrictionReport = z.infer<typeof ReportSchema>;
export const BrowserReportSchema = ReportSchema.extend({
  agent: field(60).optional(), model: field(60).optional(),
  canvasId: field(64).regex(base.CANVAS_ID_PATTERN).optional(),
});
export const TelemetryQuery = z.strictObject({
  door: z.enum(["chat","connect-mcp","observer","companion","browser","assistant"]).optional(),
  kind: z.union([ReportSchema.shape.kind,z.enum(["run","tool","limit","friction","unreported"])]).optional(),
  since: z.iso.datetime({offset:true}).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
  format: z.enum(["json","jsonl"]).optional(),
});

// Extend the public MCP registry. Reports stay out of conversation events and their replay schemas.
export * from "./agent";
export const AGENT_TOOL_INPUTS = {...base.AGENT_TOOL_INPUTS, report_friction: ReportSchema};
export type AgentToolName = keyof typeof AGENT_TOOL_INPUTS;
export type AgentToolInput<N extends AgentToolName> = z.infer<(typeof AGENT_TOOL_INPUTS)[N]>;
export const AGENT_TOOL_NAMES = Object.keys(AGENT_TOOL_INPUTS) as AgentToolName[];
export const AgentToolNameSchema = z.enum(AGENT_TOOL_NAMES);
export const AGENT_ACTIVE_TOOL_NAMES: readonly AgentToolName[] = [...base.AGENT_ACTIVE_TOOL_NAMES,"report_friction"];
export const FENCED_RUN_TOOLS: readonly AgentToolName[] = [...base.FENCED_RUN_TOOLS,"report_friction"];
export const CANVAS_READ_TOOLS: readonly AgentToolName[] = base.CANVAS_READ_TOOLS;
export const CANVAS_WRITE_TOOLS: readonly AgentToolName[] = base.CANVAS_WRITE_TOOLS;
export const SPENDING_TOOLS: readonly AgentToolName[] = base.SPENDING_TOOLS;
export const AGENT_TOOLS_PENDING: readonly AgentToolName[] = base.AGENT_TOOLS_PENDING;
export const agentToolFullName = (name: AgentToolName) => `mcp__${base.AGENT_MCP_NAME}__${name}`;

const run = z.object({
  ...base.ChatOutcomeFields,
  id: z.string(), state: z.enum(["running","finished","error","killed","cancelled"]),
  endedAt: z.string().nullable(), reason: z.string().nullable(),
}).nullable().optional();
export const ConversationResponseSchema = base.ConversationResponseSchema.extend({run});
export const ConversationsResponseSchema = base.ConversationsResponseSchema.extend({
  conversations: z.array(base.ConversationSchema.extend({run})),
});
