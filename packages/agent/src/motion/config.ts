import { lstatSync, readFileSync } from "node:fs";
import { MOTION_TOOL_NAMES, MotionRunIdSchema, type MotionMode, type MotionToolName } from "@stash/schema";

export interface MotionMcpConfig { api: string; runId: string; credential: string; tools: MotionToolName[]; /** How many the run may make. */ calls: number; /** Set only for an Original project: without it the run recreates the video. */ mode?: MotionMode }

/** The runner starts this server with a loopback address, the run's id, a private credential file, the run's tools and how many calls it may make. */
export function readMotionConfig(settings: Record<string, string | undefined> = process.env): MotionMcpConfig {
  const need = (k: string) => { const v = settings[k]; if (!v) throw new Error(`stash-motion-mcp: ${k} is not set`); return v; };
  const api = need("STASH_API"), runId = need("STASH_MOTION_RUN"), file = need("STASH_MOTION_CREDENTIAL_FILE"), names = need("STASH_MOTION_TOOLS").split(","), calls = Number(need("STASH_MOTION_CALLS"));
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/api$/.test(api) || Number(new URL(api).port) > 65535) throw new Error("stash-motion-mcp: STASH_API must be a loopback address");
  if (!MotionRunIdSchema.safeParse(runId).success) throw new Error("stash-motion-mcp: bad STASH_MOTION_RUN");
  const tools = MOTION_TOOL_NAMES.filter((n) => names.includes(n));
  if (!tools.length || tools.length !== names.length) throw new Error("stash-motion-mcp: bad STASH_MOTION_TOOLS");
  if (!Number.isSafeInteger(calls) || calls < 1) throw new Error("stash-motion-mcp: bad STASH_MOTION_CALLS");
  let credential: string;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.mode % 512 !== 0o600 || stat.uid !== process.getuid?.()) throw Error();
    credential = readFileSync(file, "utf8");
    if (!/^[A-Za-z0-9_-]{43}$/.test(credential)) throw Error();
  } catch { throw new Error("stash-motion-mcp: run credential unavailable"); }
  return { api, runId, credential, tools, calls, ...(settings.STASH_MOTION_MODE === "original" ? { mode: "original" as const } : {}) };
}
