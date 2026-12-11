/**
 * Claude through `claude -p` on Devin's Max login (never api.anthropic.com). Port of morphic copilot.ts claudePlan.
 *   argv: -p --output-format stream-json --verbose --include-partial-messages --restricted --tools ""
 *         --strict-mcp-config --mcp-config <json> --permission-mode dontAsk --allowedTools mcp__stash__*
 *         --append-system-prompt <rules> --model <id> [--resume <session id>]
 * The init event must list only mcp__stash__* tools and exactly one connected `stash` server.
 */
import { AGENT_MCP_NAME, AGENT_TOOL_NAMES, agentToolFullName, type AgentToolName } from "@stash/schema";
import { agentServerConfig } from "../config";
import { childEnv, contentText, logRaw, SESSION_RE, str, type Driver, type Sink } from "./types";

const PREFIX = `mcp__${AGENT_MCP_NAME}__`;
const KNOWN = new Map<string, AgentToolName>(AGENT_TOOL_NAMES.map((n) => [agentToolFullName(n), n]));

export function claudeArgs(o: { mcpConfig: string; model: string; resume: string | null; system: string; allowed?: readonly AgentToolName[] }): string[] {
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--restricted",
    "--tools",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    o.mcpConfig,
    "--permission-mode",
    "dontAsk",
    "--allowedTools",
    // The run's own tools by name; the wildcard only when no list is given (older callers).
    o.allowed?.length ? o.allowed.map((t) => agentToolFullName(t)).join(",") : `${PREFIX}*`,
    "--append-system-prompt",
    o.system,
    "--model",
    o.model,
    ...(o.resume ? ["--resume", o.resume] : []),
  ];
}

export function handleClaude(e: any, sink: Sink): void {
  if (!e || typeof e !== "object") return;
  if (e.type === "system") {
    if (e.subtype !== "init") return;
    const tools: string[] | null = Array.isArray(e.tools) ? e.tools.map(String) : null;
    const servers = Array.isArray(e.mcp_servers) ? e.mcp_servers : null;
    const serversOk = servers?.length === 1 && servers[0]?.name === AGENT_MCP_NAME && servers[0]?.status === "connected";
    // A non-stash name maps to itself and fails the runner's allowlist check.
    const names = (tools ?? []).map((t) => KNOWN.get(t) ?? t);
    if (!tools || !serversOk) {
      const odd = servers?.find((s: any) => s?.name !== AGENT_MCP_NAME || s?.status !== "connected");
      const detail = !tools ? "init:no_tools" : odd ? `${logRaw(odd?.name, "server")}:${logRaw(odd?.status, "no_status")}` : `servers:${servers?.length ?? "none"}`;
      return sink.violation("The agent was stopped: it reported a tool outside Stash House.", detail);
    }
    return sink.init(names, SESSION_RE.test(str(e.session_id)) ? e.session_id : null, e.tools);
  }
  if (e.type === "stream_event") {
    const ev = e.event;
    if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta" && typeof ev.delta.text === "string" && ev.delta.text) sink.delta(ev.delta.text);
    return;
  }
  if (e.type === "assistant") {
    for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) sink.text(b.text);
      // Any other tool block (server_tool_use, web_search_tool_use, ...) is a tool outside Stash House.
      else if (typeof b?.type === "string" && b.type !== "tool_use" && b.type.endsWith("tool_use"))
        return sink.violation("The agent was stopped: it reached for a tool outside Stash House.", b.name === undefined || b.name === null || b.name === "" ? b.type : `${b.type}:${logRaw(b.name, "")}`);
      else if (b?.type === "tool_use") {
        const id = typeof b.id === "string" ? b.id.slice(0, 100) : "";
        const known = KNOWN.get(String(b.name)) ?? null;
        sink.toolCall(id, known, b.input ?? {}, logRaw(b.name, "tool_use"));
      }
    }
    return;
  }
  if (e.type === "user") {
    for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (b?.type !== "tool_result") continue;
      sink.toolResult(typeof b.tool_use_id === "string" ? b.tool_use_id.slice(0, 100) : "", b.is_error !== true, contentText(b.content));
    }
    return;
  }
  if (e.type === "result") {
    if (SESSION_RE.test(str(e.session_id))) sink.session(e.session_id);
    if (e.is_error || (e.subtype && e.subtype !== "success")) return sink.error(str(e.subtype) || "result");
    return sink.done(str(e.result));
  }
  // Anything else (rate_limit_event, ...) carries no tool or text; the runner still refuses every call before init.
}

export const claudeDriver: Driver = {
  label: "Claude CLI",
  async prepare(i) {
    const mcpConfig = JSON.stringify({ mcpServers: { [AGENT_MCP_NAME]: { type: "stdio", command: i.mcp.command, args: i.mcp.args, env: i.mcp.env } } });
    return {
      launch: {
        bin: agentServerConfig().claudeBin,
        args: claudeArgs({ mcpConfig, model: i.model, resume: i.resume, system: i.system, allowed: [...i.allowed] }),
        env: childEnv(),
        cwd: i.workRoot,
        stdin: i.prompt,
      },
      handle: handleClaude,
    };
  },
};
