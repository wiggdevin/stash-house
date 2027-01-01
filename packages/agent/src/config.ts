import { lstatSync, readFileSync } from "node:fs";
import { AgentContextSchema, AgentScopeSchema, LoopSeatSettingSchema, MAKER_TOOL_INPUTS, WORKSPACE_AGENT_TOOLS, type AgentContext, type AgentScope, type LoopSeatSetting } from "@stash/schema";

export interface AgentMcpConfig {
  api: string; sync: string; agentName: string; scope: AgentScope; context: AgentContext; runId: string;
  allowGeneration: boolean; maxGenerations: number; maxRemovals: number;
  tools?: ReadonlySet<string> | null; maxCalls?: number; mode?: "open" | "google"; credential?: string;
  grantFrameIds?: readonly string[]; fenceFrameId?: string; maxCardCanvasBytes?: number; outsideAgent?: boolean; ownerAutonomy?: boolean; seat?: LoopSeatSetting;
  /** The canvas references this run was told to build a new site from; absent when it was not. */
  references?: readonly string[];
}

const LOOPBACK_URL = /^(https?|wss?):\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+(\/.*)?$/;

export function readRunCredentialFile(file: string, errorMessage: string): string {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.mode % 512 !== 0o600 || stat.uid !== process.getuid?.()) throw Error();
    const credential = readFileSync(file, "utf8");
    if (!/^[A-Za-z0-9_-]{43}$/.test(credential)) throw Error();
    return credential;
  } catch {
    throw new Error(errorMessage);
  }
}

export function readConfig(settings: Record<string, string | undefined> = process.env): AgentMcpConfig {
  const need = (k: string) => { const v = settings[k]; if (!v) throw new Error(`stash-mcp: ${k} is not set`); return v; };
  const num = (k: string, d: number) => { const n = Number(settings[k] ?? d); return Number.isInteger(n) && n >= 0 ? n : d; };
  const api = need("STASH_API"), sync = need("STASH_SYNC");
  if (!LOOPBACK_URL.test(api) || !LOOPBACK_URL.test(sync)) throw new Error("stash-mcp: STASH_API and STASH_SYNC must be loopback URLs");
  const agentName = need("STASH_AGENT_NAME");
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(agentName)) throw new Error("stash-mcp: bad STASH_AGENT_NAME");
  const mode = settings.STASH_AGENT_AUTH_MODE ?? "open";
  let credential: string | undefined;
  if (mode === "google") {
    const badApi = !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/api$/.test(api) || Number(new URL(api).port) > 65535;
    const badSync = !/^ws:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(sync) || Number(new URL(sync).port) > 65535;
    if (badApi || badSync) throw new Error("invalid private MCP address");
    credential = readRunCredentialFile(need("STASH_AGENT_CREDENTIAL_FILE"), "private run credential unavailable");
  } else if (mode !== "open" || settings.STASH_AGENT_CREDENTIAL_FILE) throw new Error("invalid MCP authority");
  let seat: LoopSeatSetting | undefined;
  if (settings.STASH_AGENT_SEAT !== undefined) {
    try { seat = LoopSeatSettingSchema.parse(JSON.parse(settings.STASH_AGENT_SEAT)); } catch { throw new Error("stash-mcp: bad STASH_AGENT_SEAT"); }
  }
  if (seat && (mode === "google" || settings.STASH_AGENT_FENCE_FRAME !== undefined)) throw new Error("stash-mcp: a seat runs only in open mode and never fenced");
  const fenceRaw = settings.STASH_AGENT_FENCE_FRAME;
  if (fenceRaw !== undefined && (!fenceRaw || fenceRaw.length > 100)) throw new Error("stash-mcp: bad STASH_AGENT_FENCE_FRAME");
  const outsideAgent = settings.STASH_AGENT_OUTSIDE === "1";
  const context = AgentContextSchema.parse(JSON.parse(need("STASH_AGENT_CONTEXT")));
  return {
    mode, credential, api, sync, agentName, scope: AgentScopeSchema.parse(JSON.parse(need("STASH_AGENT_SCOPE"))),
    context: seat ? { ...context, selectedNodeIds: [], itemIds: [], siteStart: undefined, siteSelection: undefined, picks: undefined } : context,
    runId: need("STASH_AGENT_RUN"), allowGeneration: settings.STASH_AGENT_ALLOW_GENERATE === "1",
    maxGenerations: num("STASH_AGENT_MAX_GENERATE", 4), maxRemovals: num("STASH_AGENT_MAX_REMOVE", 20),
    tools: settings.STASH_AGENT_TOOLS === undefined ? null : new Set(settings.STASH_AGENT_TOOLS.split(",").filter(Boolean)),
    maxCalls: num("STASH_AGENT_MAX_CALLS", 60), grantFrameIds: mode === "google" || seat ? [] : idList(settings.STASH_AGENT_FRAME_GRANTS, 200),
    references: seat ? [] : idList(settings.STASH_AGENT_REFERENCES, 500),
    ownerAutonomy: settings.STASH_AGENT_OWNER_AUTONOMY === "1" && !outsideAgent,
    ...(outsideAgent ? { outsideAgent: true } : {}),
    ...(fenceRaw !== undefined ? { fenceFrameId: fenceRaw } : {}), ...(seat ? { seat } : {}),
  };
}

function idList(raw: string | undefined, max: number): string[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 200).slice(0, max) : [];
  } catch { return []; }
}

const excludedGoogleTools = new Set([
  "estimate_generation", "generate_image", "remix_image", "get_generation", "view_frame", "set_text", "replace_image",
  ...Object.keys(MAKER_TOOL_INPUTS).filter((n) => n !== "search_web_references"),
  ...WORKSPACE_AGENT_TOOLS,
]);
export const googleToolAllowed = (name: string): boolean => !excludedGoogleTools.has(name);
