/**
 * Settings of the stash MCP server. apps/web/src/agent-server/runner.ts sets them per chat run; they hold no secrets.
 * The child process of `claude -p` gets an allowlisted environment, and this server gets only these keys plus PATH/HOME.
 */
import { readFileSync,lstatSync } from "node:fs";
import { MAKER_TOOL_INPUTS, AgentContextSchema, AgentScopeSchema, type AgentContext, type AgentScope } from "@stash/schema";

export interface AgentMcpConfig {
  /** Loopback base of the web API, e.g. http://127.0.0.1:5330/api */
  api: string;
  /** Loopback sync server, e.g. ws://127.0.0.1:5331 */
  sync: string;
  /** Op origin name: writes use `agent:<name>`. */
  agentName: string;
  scope: AgentScope;
  context: AgentContext;
  /** Chat run id: sent as x-stash-agent-run on API calls so generation jobs are tied to the run. */
  runId: string;
  allowGeneration: boolean;
  maxGenerations: number;
  maxRemovals: number;
  /** The tools this run may call (null: every tool of the scope, for older callers and tests). */
  tools?: ReadonlySet<string> | null;
  /** Tool calls the server answers in this run; later calls are refused. */
  maxCalls?: number;
  mode?: "open"|"google";
  credential?:string;
  /**
   * Frames whose unlocked direct layers move, resize and set_style may edit (W1-D): the server resolved them once at
   * send time from its read of the canvas (STASH_AGENT_FRAME_GRANTS). Missing or empty: none. Never in Google mode.
   */
  grantFrameIds?: readonly string[];
  /**
   * Outside agents only (the Connect route sets it): card and canvas writes are capped at this many encoded bytes, and
   * stricter outside-agent authority checks apply. Missing: in-app chat (no cap).
   */
  maxCardCanvasBytes?: number;
  /** Explicit flag for Connect / companion outside-agent calls. */
  outsideAgent?: boolean;
}

export const MCP_SETTING_KEYS = [
  "STASH_API",
  "STASH_SYNC",
  "STASH_AGENT_NAME",
  "STASH_AGENT_SCOPE",
  "STASH_AGENT_CONTEXT",
  "STASH_AGENT_RUN",
  "STASH_AGENT_ALLOW_GENERATE",
  "STASH_AGENT_MAX_GENERATE",
  "STASH_AGENT_MAX_REMOVE",
  "STASH_AGENT_TOOLS",
  "STASH_AGENT_MAX_CALLS",
  "STASH_AGENT_AUTH_MODE",
  "STASH_AGENT_CREDENTIAL_FILE",
  "STASH_AGENT_FRAME_GRANTS",
] as const;

type Settings = Record<string, string | undefined>;

const LOOPBACK_URL = /^(https?|wss?):\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+(\/.*)?$/;

/** Parse and check the settings; throws on anything missing or non-loopback. */
export function readConfig(settings: Settings = process.env): AgentMcpConfig {
  const need = (k: (typeof MCP_SETTING_KEYS)[number]) => {
    const v = settings[k];
    if (!v) throw new Error(`stash-mcp: ${k} is not set`);
    return v;
  };
  const api = need("STASH_API");
  const sync = need("STASH_SYNC");
  if (!LOOPBACK_URL.test(api) || !LOOPBACK_URL.test(sync)) throw new Error("stash-mcp: STASH_API and STASH_SYNC must be loopback URLs");
  const agentName = need("STASH_AGENT_NAME");
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(agentName)) throw new Error("stash-mcp: bad STASH_AGENT_NAME");
  const num = (k: (typeof MCP_SETTING_KEYS)[number], d: number) => {
    const n = Number(settings[k] ?? d);
    return Number.isInteger(n) && n >= 0 ? n : d;
  };
  const mode=settings.STASH_AGENT_AUTH_MODE??"open";
  let credential:string|undefined;
  if(mode==="google"){
    if(!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/api$/.test(api)||!/^ws:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(sync)||
      Number(new URL(api).port)>65535||Number(new URL(sync).port)>65535)throw new Error("invalid private MCP address");
    const file=need("STASH_AGENT_CREDENTIAL_FILE");
    try{
      const stat=lstatSync(file);
      if(!stat.isFile()||stat.mode%512!==0o600||stat.uid!==process.getuid?.())throw Error();
      credential=readFileSync(file,"utf8");
      if(!/^[A-Za-z0-9_-]{43}$/.test(credential))throw Error();
    }catch{throw new Error("private run credential unavailable");}
  }else if(mode!=="open"||settings.STASH_AGENT_CREDENTIAL_FILE)throw new Error("invalid MCP authority");
  return {
    mode,credential,
    api,
    sync,
    agentName,
    scope: AgentScopeSchema.parse(JSON.parse(need("STASH_AGENT_SCOPE"))),
    context: AgentContextSchema.parse(JSON.parse(need("STASH_AGENT_CONTEXT"))),
    runId: need("STASH_AGENT_RUN"),
    allowGeneration: settings.STASH_AGENT_ALLOW_GENERATE === "1",
    maxGenerations: num("STASH_AGENT_MAX_GENERATE", 4),
    maxRemovals: num("STASH_AGENT_MAX_REMOVE", 20),
    tools: settings.STASH_AGENT_TOOLS === undefined ? null : new Set(settings.STASH_AGENT_TOOLS.split(",").filter(Boolean)),
    maxCalls: num("STASH_AGENT_MAX_CALLS", 60),
    grantFrameIds: mode === "google" ? [] : frameGrants(settings.STASH_AGENT_FRAME_GRANTS),
  };
}

/** The send-time frame grant list: a JSON array of node ids; anything else grants nothing. Same bound as `selectedNodeIds` (200). */
function frameGrants(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 100).slice(0, 200) : [];
  } catch {
    return [];
  }
}

// set_text and replace_image (W2-5a) follow set_style, a maker tool: never in Google mode.
const excludedGoogleTools=new Set(["estimate_generation","generate_image","remix_image","get_generation","view_frame","set_text","replace_image",...Object.keys(MAKER_TOOL_INPUTS).filter(n=>n!=="search_web_references")]);
export function googleToolAllowed(name:string):boolean {return !excludedGoogleTools.has(name);}
