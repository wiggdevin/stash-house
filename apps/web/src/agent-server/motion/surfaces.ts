/** How each provider's CLI is set up for a motion run. The drivers are the chat ones; only this description differs. */
import { MOTION_RUN_LIMITS } from "@stash/data";
import { MOTION_CALL_IMAGES, MOTION_MCP_NAME, MOTION_MODEL_REGISTRY, MOTION_STUDIO_LIMITS, MOTION_TOOL_NAMES, type MotionModelEntry, type MotionModel, type MotionRole, type MotionToolName } from "@stash/schema";
import { agentServerConfig, type AgentServerConfig } from "../config";
import { agyDriver } from "../drivers/agy";
import { claudeDriver } from "../drivers/claude";
import { codexDriver } from "../drivers/codex";
import { STASH_SURFACE, type SurfaceDriver, type ToolSurface } from "../drivers/types";
import { runnerAvailability } from "../models";

/** The wrapper stops its own process tree in up to 3 seconds after a TERM, so the KILL that follows must wait longer. */
export const DEEPSEEK_GRACE_MS = 6000, GRACE_MS = 2000;
/** After a KILL the wrapper's own guard needs up to 3 seconds to stop the job, which runs in a session we cannot see into. */
export const DEEPSEEK_GUARD_MS = 3500;
/** Kept back from DeepSeek's 20 minutes for stopping it and tidying up, so that the whole run stays inside them. */
export const DEEPSEEK_CLEANUP_MS = 20_000;
/**
 * The least working time a DeepSeek fix turn is started with. It has to read the whole brief, look at frames, hand in a
 * change and answer every finding. Real fix turns took just under two minutes, and DeepSeek needed over one and a half
 * for a first hand-in, so a turn with less than three would mostly be cut off halfway.
 */
export const DEEPSEEK_FIX_MIN_MS = 3 * 60_000;
/**
 * How long the JSON text of a call with the largest spec can get, in characters. A CLI writes it as JSON, where a
 * character may become six (\u0061), and a second time as a string inside JSON, which adds one more for the backslash.
 */
export const LARGEST_CALL = 8 * MOTION_STUDIO_LIMITS.maxBytes;
export const motionDrivers: Record<MotionModelEntry["runner"], SurfaceDriver> = { "claude-cli": claudeDriver, "codex-cli": codexDriver, "agy-cli": agyDriver, "deepseek-cli": { ...codexDriver, label: "DeepSeek" } };

export function motionSurface(entry: MotionModelEntry, deadlineAt: number, calls: number = MOTION_RUN_LIMITS.calls, cfg: AgentServerConfig = agentServerConfig()): ToolSurface<MotionToolName> {
  const left = () => Math.max(1000, deadlineAt - Date.now());
  // The wrapper reads 0 as its own full limit, so a run with no whole second left must not start it.
  const seconds = () => { const s = Math.floor((deadlineAt - Date.now()) / 1000); if (s < 1) throw new Error("no time left"); return String(s); };
  const base: ToolSurface<MotionToolName> = {
    server: MOTION_MCP_NAME, names: MOTION_TOOL_NAMES,
    // Every tool that can answer with pictures, and as many as a run can be shown: one it is given and may not open would end it.
    sight: new Set<MotionToolName>(["motion_get_brief", "motion_view_frames", "motion_submit_spec", "motion_patch_spec"]), imageReads: MOTION_CALL_IMAGES * calls,
    codex: { ...STASH_SURFACE.codex, effort: "high" }, hookChars: LARGEST_CALL, timeoutMs: left(), ephemeral: true,
  };
  if (entry.runner !== "deepseek-cli") return base;
  // The wrapper gets its own key and picks its own model and effort. It takes no other service tier, and each of its jobs ends with the run.
  return { ...base, codex: { bin: cfg.deepseekBin, signIn: false, effort: "high", tier: null, template: "gpt-6.3-astra", outputToFile: true, env: () => ({ ZS_DEEPSEEK_LIMIT_S: seconds() }) } };
}

export interface MotionModelInfo { id: MotionModel; label: string; provider: MotionModelEntry["provider"]; roles: readonly MotionRole[]; available: boolean; reason: string | null }
export const motionModels = (cfg: AgentServerConfig = agentServerConfig()): MotionModelInfo[] => MOTION_MODEL_REGISTRY.map((m) => ({ id: m.id, label: m.label, provider: m.provider, roles: m.roles, ...motionAvailability(m, cfg) }));
/** A motion run has its own credential, which private (Google) servers do not know, so no provider runs there yet. */
export function motionAvailability(entry: MotionModelEntry, cfg: AgentServerConfig = agentServerConfig()): { available: boolean; reason: string | null } {
  if (process.env.STASH_AUTH_MODE === "google") return { available: false, reason: "Motion runs are not enabled on a private server yet." };
  return runnerAvailability(entry.runner, cfg);
}
