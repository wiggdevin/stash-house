/** Motion Studio runs: which models may do what, the run request, and the tools of the motion MCP server. */
import { z } from "zod";
import { MOTION_STUDIO_LIMITS, MotionStudioPartRefSchema } from "./motion-studio";

export const MOTION_MCP_NAME = "stash_motion";
export const MotionRoleSchema = z.enum(["maker", "auditor"]);
export type MotionRole = z.infer<typeof MotionRoleSchema>;
/** Recreate the video, or make something original with the video as a motion reference. */
export const MotionModeSchema = z.enum(["recreate", "original"]);
export type MotionMode = z.infer<typeof MotionModeSchema>;

export interface MotionModelEntry {
  readonly id: string; readonly label: string; readonly provider: "claude" | "gpt" | "gemini" | "deepseek";
  readonly runner: "claude-cli" | "codex-cli" | "agy-cli" | "deepseek-cli"; readonly roles: readonly MotionRole[];
  /** Hard limit for the whole run: preparation, the model's work and cleanup. */
  readonly maxMs: number;
}
/** Kept apart from the chat registry: chat never offers DeepSeek, and a motion run has its own limits. */
export const MOTION_MODEL_REGISTRY = [
  { id: "claude-opus-5-6", label: "Claude Opus 5.6", provider: "claude", runner: "claude-cli", roles: ["maker", "auditor"], maxMs: 45 * 60_000 },
  { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", provider: "gpt", runner: "codex-cli", roles: ["maker", "auditor"], maxMs: 45 * 60_000 },
  { id: "gemini-4-neon-high", label: "Gemini 4 Neon", provider: "gemini", runner: "agy-cli", roles: ["maker", "auditor"], maxMs: 45 * 60_000 },
  { id: "deepseek-flash", label: "DeepSeek Flash", provider: "deepseek", runner: "deepseek-cli", roles: ["maker"], maxMs: 20 * 60_000 },
] as const satisfies readonly MotionModelEntry[];
export type MotionModel = (typeof MOTION_MODEL_REGISTRY)[number]["id"];
export const MotionModelSchema = z.enum(MOTION_MODEL_REGISTRY.map((m) => m.id) as unknown as readonly [MotionModel, ...MotionModel[]]);
/** A model id as a stored run keeps it. A run stays readable after its model leaves the registry, so this is not today's list. */
export const StoredMotionModelSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/);
export const motionModelEntry = (id: MotionModel): MotionModelEntry => MOTION_MODEL_REGISTRY.find((m) => m.id === id)!;
export const motionRoleAllowed = (model: MotionModel, role: MotionRole): boolean => motionModelEntry(model).roles.includes(role);

export const MotionProjectIdSchema = z.string().regex(/^mp_[a-f0-9]{32}$/);
export const MotionRunIdSchema = z.string().regex(/^mr_[a-f0-9]{32}$/);
const revision = z.number().int().min(0).max(1e6);
export const MOTION_SELECTION_MAX = 200;
/** Parts, or single letters and words of a split part (`headline.3`), as everywhere in the spec. */
export const MotionSelectionSchema = z.array(MotionStudioPartRefSchema).min(1).max(MOTION_SELECTION_MAX).nullable();
export const MotionRunRequestSchema = z.strictObject({
  projectId: MotionProjectIdSchema, model: MotionModelSchema, role: MotionRoleSchema.default("maker"), baseRevision: revision,
  selection: MotionSelectionSchema.default(null), instruction: z.string().trim().max(8000).default(""),
}).superRefine((r, ctx) => {
  if (!motionRoleAllowed(r.model, r.role)) ctx.addIssue({ code: "custom", path: ["role"], message: `${motionModelEntry(r.model).label} cannot be an auditor` });
  if (r.role === "auditor" && r.baseRevision === 0) ctx.addIssue({ code: "custom", path: ["baseRevision"], message: "a project with no version has nothing to audit" });
  if (r.selection && r.baseRevision === 0) ctx.addIssue({ code: "custom", path: ["selection"], message: "a project with no version has no parts to select" });
});
export type MotionRunRequest = z.infer<typeof MotionRunRequestSchema>;

/** How often the maker may work on an auditor's findings: once, unless the person asks for a second round. */
export const MOTION_FIX_ROUNDS_MAX = 2;

export const MOTION_SHEET_FRAMES_MAX = 9, MOTION_FINDINGS_MAX = 60;
/** `spec` and `patch` stay loose here: the server checks them and answers with the few places that are wrong, not with a schema dump. */
export const MOTION_TOOL_INPUTS = {
  motion_get_brief: z.object({ page: z.number().int().min(1).max(2000).default(1).describe("page number, from 1; page 1 says how many there are") }),
  motion_view_frames: z.object({ timesMs: z.array(z.number().min(0).max(120_000)).min(1).max(MOTION_SHEET_FRAMES_MAX).describe(`1 to ${MOTION_SHEET_FRAMES_MAX} times in milliseconds; they come back labelled with their number and time`),
    interaction: z.string().min(1).max(80).optional().describe("the id of an interaction in the stored spec: shows the stored piece alone at these times, which lie between its two markers, with everything else at rest when it owns parts") }),
  motion_submit_spec: z.object({ baseRevision: revision.describe("the revision your work started from"), spec: z.looseObject({}).describe("the whole motion spec, as the brief describes it") }),
  motion_patch_spec: z.object({
    baseRevision: revision.describe("the revision your work started from"),
    parts: z.array(MotionStudioPartRefSchema).min(1).max(MOTION_STUDIO_LIMITS.maxParts).optional().describe("the parts this patch changes; everything inside them is included. Leave it out when the run is limited to selected parts"),
    patch: z.looseObject({}).describe("the changes, as the brief describes them"),
  }),
  motion_report_audit: z.object({
    verdict: z.enum(["pass", "fix"]), summary: z.string().max(2000),
    findings: z.array(z.object({
      part: MotionStudioPartRefSchema.describe("the part of the spec it is about; for something that is missing, the part it should be in or beside"), t: z.number().min(0).max(120_000).describe("a time in milliseconds at which it can be seen"),
      issue: z.string().trim().min(1).max(600).describe("what differs from the video"), fix: z.string().trim().min(1).max(600).describe("what would put it right, with numbers where you have them"),
    })).max(MOTION_FINDINGS_MAX),
  }),
  motion_answer_findings: z.object({
    answers: z.array(z.object({
      finding: z.number().int().min(1).max(MOTION_FINDINGS_MAX).describe("the number of the finding"), done: z.enum(["fixed", "left"]).describe("fixed only when a stored change deals with it"),
      why: z.string().trim().min(1).max(600).describe("one plain sentence: what you changed, or why you left it as it is"),
    })).min(1).max(MOTION_FINDINGS_MAX),
  }),
} as const;
export type MotionToolName = keyof typeof MOTION_TOOL_INPUTS;
/** What the model is shown of a tool's input. An Original project has no video to differ from, so its auditor is asked in other words for the same report. */
export function motionToolInput(tool: MotionToolName, mode: MotionMode) {
  if (mode !== "original" || tool !== "motion_report_audit") return MOTION_TOOL_INPUTS[tool];
  const report = MOTION_TOOL_INPUTS.motion_report_audit, finding = report.shape.findings.element;
  return report.extend({ findings: z.array(finding.extend({ issue: finding.shape.issue.describe("what is wrong, and what you saw that shows it"), part: finding.shape.part.describe("the part of the spec it is about; for something the request asks for and the piece lacks, the part it should be in or beside") })).max(MOTION_FINDINGS_MAX) });
}
export const MOTION_TOOL_NAMES = Object.keys(MOTION_TOOL_INPUTS) as MotionToolName[];
/** A tool name as a stored run keeps it, for the same reason as StoredMotionModelSchema. */
export const StoredMotionToolSchema = z.string().regex(/^motion_[a-z_]{1,60}$/);
export type MotionAudit = z.infer<(typeof MOTION_TOOL_INPUTS)["motion_report_audit"]>;
/** Findings are numbered from 1, in the order of their report. */
export type MotionFinding = MotionAudit["findings"][number];
export type MotionAnswer = z.infer<(typeof MOTION_TOOL_INPUTS)["motion_answer_findings"]>["answers"][number];

/** The tools a run may call. An auditor never writes, and a run held to a selection never replaces the whole spec. A first run can patch too: what it has just stored. Only a maker that was given findings answers them. */
export function motionToolsFor(role: MotionRole, selection: readonly string[] | null, findings = false): MotionToolName[] {
  if (role === "auditor") return ["motion_get_brief", "motion_view_frames", "motion_report_audit"];
  return ["motion_get_brief", "motion_view_frames", ...(selection ? [] : ["motion_submit_spec" as const]), "motion_patch_spec", ...(findings ? ["motion_answer_findings" as const] : [])];
}

export const MotionCallRequestSchema = z.strictObject({ tool: z.enum(MOTION_TOOL_NAMES as [MotionToolName, ...MotionToolName[]]), input: z.unknown() });
/** The most pictures one answer brings. A run can be shown as many with each of its calls: pages of the brief bring pictures of the look each time they are read. */
export const MOTION_CALL_IMAGES = 4;
/** What the MCP server gets back: text for the model, and pictures for a frame sheet. */
export const MotionCallResponseSchema = z.object({ text: z.string(), images: z.array(z.object({ data: z.string(), mimeType: z.literal("image/jpeg") })).max(MOTION_CALL_IMAGES).default([]) });
export type MotionCallResponse = z.infer<typeof MotionCallResponseSchema>;
export const MOTION_RUN_HEADER = "x-stash-motion-run", MOTION_CREDENTIAL_HEADER = "x-stash-motion-credential";
/** Room for the largest spec with every character written as a six-byte JSON escape, plus the envelope. */
export const MOTION_CALL_MAX_BYTES = 6 * MOTION_STUDIO_LIMITS.maxBytes + 64 * 1024;

export const MotionRunStatusSchema = z.enum(["running", "done", "stopped", "failed", "expired"]);
export type MotionRunStatus = z.infer<typeof MotionRunStatusSchema>;
