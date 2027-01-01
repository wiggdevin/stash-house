import { MOTION_TOOL_NAMES, MotionRunIdSchema, type MotionMode, type MotionToolName } from "@stash/schema";
import { readRunCredentialFile } from "../config";

export interface MotionMcpConfig {
  api: string;
  runId: string;
  credential: string;
  tools: MotionToolName[];
  /** How many the run may make. */
  calls: number;
  /** Set only for an Original project: without it the run recreates the video. */
  mode?: MotionMode;
}

/** Reads motion MCP config (loopback API, run id, private credential file, allowed tools, call budget). */
export function readMotionConfig(settings: Record<string, string | undefined> = process.env): MotionMcpConfig {
  const need = (k: string) => { const v = settings[k]; if (!v) throw new Error(`stash-motion-mcp: ${k} is not set`); return v; };
  const api = need("STASH_API");
  const runId = need("STASH_MOTION_RUN");
  const file = need("STASH_MOTION_CREDENTIAL_FILE");
  const names = need("STASH_MOTION_TOOLS").split(",");
  const calls = Number(need("STASH_MOTION_CALLS"));
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/api$/.test(api) || Number(new URL(api).port) > 65535) {
    throw new Error("stash-motion-mcp: STASH_API must be a loopback address");
  }
  if (!MotionRunIdSchema.safeParse(runId).success) throw new Error("stash-motion-mcp: bad STASH_MOTION_RUN");
  const tools = MOTION_TOOL_NAMES.filter((n) => names.includes(n));
  if (!tools.length || tools.length !== names.length) throw new Error("stash-motion-mcp: bad STASH_MOTION_TOOLS");
  if (!Number.isSafeInteger(calls) || calls < 1) throw new Error("stash-motion-mcp: bad STASH_MOTION_CALLS");
  const credential = readRunCredentialFile(file, "stash-motion-mcp: run credential unavailable");
  return {
    api, runId, credential, tools, calls,
    ...(settings.STASH_MOTION_MODE === "original" ? { mode: "original" as const } : {}),
  };
}
