/**
 * Settings of the stash MCP server. apps/web/src/agent-server/runner.ts sets them per chat run; they hold no secrets.
 * The child process of `claude -p` gets an allowlisted environment, and this server gets only these keys plus PATH/HOME.
 */
import { AgentContextSchema, AgentScopeSchema, type AgentContext, type AgentScope } from "@stash/schema";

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
  return {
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
  };
}
