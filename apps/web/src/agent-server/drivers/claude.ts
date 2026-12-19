import { AGENT_MCP_NAME, AGENT_TOOL_NAMES, agentToolFullName, type AgentToolName } from "@stash/schema";
import { agentServerConfig } from "../config";
import { childEnv, contentText, logRaw, SESSION_RE, str, type Driver, type Sink } from "./types";

const PREFIX = `mcp__${AGENT_MCP_NAME}__`;
const KNOWN = new Map<string, AgentToolName>(AGENT_TOOL_NAMES.map((n) => [agentToolFullName(n), n]));
const BARE = new Set<string>(AGENT_TOOL_NAMES);
const SYNTHETIC_FILLER = "No response requested.";

export const TOOL_NAME_LINE = `Tool names: every tool is called as ${PREFIX}<name> (view_items is ${PREFIX}view_items). A short name alone fails.`;
export const CORRECTIVE_TURN = `Your tool calls failed only because of their names. Every tool is called as ${PREFIX}<name>, for example ${PREFIX}view_items. The connection works. Do the request now.`;

export function claudeArgs(o: { mcpConfig: string; model: string; resume: string | null; system: string; allowed?: readonly AgentToolName[] }): string[] {
  return [
    "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--restricted",
    "--tools", "", "--strict-mcp-config", "--mcp-config", o.mcpConfig, "--permission-mode", "dontAsk",
    "--allowedTools", o.allowed?.length ? o.allowed.map((t) => agentToolFullName(t)).join(",") : `${PREFIX}*`,
    "--append-system-prompt", o.system, "--model", o.model, ...(o.resume ? ["--resume", o.resume] : []),
  ];
}

const isSyntheticFiller = (content: unknown): boolean =>
  Array.isArray(content) && content.length > 0 && content.every((b) => b?.type === "text" && typeof b.text === "string" && b.text.trim() === SYNTHETIC_FILLER);

const runState = new WeakMap<Sink, { synthetic: boolean; filler: boolean }>();

export function handleClaude(e: any, sink: Sink): void {
  if (!e || typeof e !== "object") return;
  let state = runState.get(sink);
  if (!state) runState.set(sink, (state = { synthetic: false, filler: false }));
  if (e.type === "system") {
    if (e.subtype !== "init") return;
    const tools: string[] | null = Array.isArray(e.tools) ? e.tools.map(String) : null;
    const servers = Array.isArray(e.mcp_servers) ? e.mcp_servers : null;
    const serversOk = servers?.length === 1 && servers[0]?.name === AGENT_MCP_NAME && servers[0]?.status === "connected";
    if (!tools || !serversOk) {
      const odd = servers?.find((s: any) => s?.name !== AGENT_MCP_NAME || s?.status !== "connected");
      const detail = !tools ? "init:no_tools" : odd ? `${logRaw(odd?.name, "server")}:${logRaw(odd?.status, "no_status")}` : `servers:${servers?.length ?? "none"}`;
      return sink.violation("The agent was stopped: it reported a tool outside Stash House.", detail);
    }
    return sink.init(tools.map((t) => KNOWN.get(t) ?? (BARE.has(t) ? `bare:${t}` : t)), SESSION_RE.test(str(e.session_id)) ? e.session_id : null, e.tools);
  }
  if (e.type === "stream_event") {
    const ev = e.event;
    if (ev?.type === "message_start") state.synthetic = ev.message?.model === "<synthetic>";
    else if (state.synthetic) return;
    if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta" && typeof ev.delta.text === "string" && ev.delta.text) sink.delta(ev.delta.text);
    return;
  }
  if (e.type === "assistant") {
    if (e.message?.model === "<synthetic>" && isSyntheticFiller(e.message.content)) { state.filler = true; return; }
    for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) sink.text(b.text);
      else if (typeof b?.type === "string" && b.type !== "tool_use" && b.type.endsWith("tool_use"))
        return sink.violation("The agent was stopped: it reached for a tool outside Stash House.", b.name === undefined || b.name === null || b.name === "" ? b.type : `${b.type}:${logRaw(b.name, "")}`);
      else if (b?.type === "tool_use")
        sink.toolCall(typeof b.id === "string" ? b.id.slice(0, 100) : "", KNOWN.get(String(b.name)) ?? null, b.input ?? {}, logRaw(b.name, "tool_use"));
    }
    return;
  }
  if (e.type === "user") {
    for (const b of Array.isArray(e.message?.content) ? e.message.content : [])
      if (b?.type === "tool_result") sink.toolResult(typeof b.tool_use_id === "string" ? b.tool_use_id.slice(0, 100) : "", b.is_error !== true, contentText(b.content));
    return;
  }
  if (e.type === "result") {
    if (SESSION_RE.test(str(e.session_id))) sink.session(e.session_id);
    if (e.is_error || (e.subtype && e.subtype !== "success")) return sink.error(str(e.subtype) || "result");
    const filler = str(e.result).trim() === SYNTHETIC_FILLER;
    return sink.done(filler ? "" : str(e.result), filler || (state.filler && !str(e.result).trim()));
  }
}

export const claudeDriver: Driver = {
  label: "Claude CLI",
  corrective: CORRECTIVE_TURN,
  async prepare(i) {
    const mcpConfig = JSON.stringify({ mcpServers: { [AGENT_MCP_NAME]: { type: "stdio", command: i.mcp.command, args: i.mcp.args, env: i.mcp.env } } });
    return {
      launch: {
        bin: agentServerConfig().claudeBin,
        args: claudeArgs({ mcpConfig, model: i.model, resume: i.resume, system: `${i.system}\n${TOOL_NAME_LINE}`, allowed: [...i.allowed] }),
        env: childEnv(), cwd: i.workRoot, stdin: i.prompt,
      },
      handle: handleClaude,
    };
  },
};
