/**
 * Claude through `claude -p` on the user's Max login (never api.anthropic.com). Port of morphic copilot.ts claudePlan.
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
const BARE = new Set<string>(AGENT_TOOL_NAMES);
/**
 * The last line of the Claude system text (fix batch 2). The shared rules name tools by their short names and Opus
 * copies them; this line, after everything the runner passes, names the real form. Claude only: Codex and agy call
 * the tools by other names.
 */
export const TOOL_NAME_LINE = `Tool names: every tool is called as ${PREFIX}<name> (view_items is ${PREFIX}view_items). A short name alone fails.`;
/** The user turn of the one corrective attempt after a turn whose only tool calls used short names (fix batch 2). */
export const CORRECTIVE_TURN = `Your tool calls failed only because of their names. Every tool is called as ${PREFIX}<name>, for example ${PREFIX}view_items. The connection works. Do the request now.`;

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

/** The CLI's own filler for a turn that ended after a tool result. Other `<synthetic>` entries (API errors) still show. */
const SYNTHETIC_FILLER = "No response requested.";
const isSyntheticFiller = (content: unknown): boolean =>
  Array.isArray(content) && content.length > 0 && content.every((b) => b?.type === "text" && typeof b.text === "string" && b.text.trim() === SYNTHETIC_FILLER);

/**
 * Per run (one Sink per run): whether the message being streamed is a `<synthetic>` one, whose deltas are held until
 * its full entry shows whether it is the filler (fixback D item 3), and whether a filler answer was dropped.
 */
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
    // A non-stash name maps to itself and fails the runner's allowlist check. Only a full mcp__stash__ name maps to a
    // Stash tool: a bare Stash name is marked so it fails too (1E; the log names it as sent, from `e.tools`).
    const names = (tools ?? []).map((t) => KNOWN.get(t) ?? (BARE.has(t) ? `bare:${t}` : t));
    if (!tools || !serversOk) {
      const odd = servers?.find((s: any) => s?.name !== AGENT_MCP_NAME || s?.status !== "connected");
      const detail = !tools ? "init:no_tools" : odd ? `${logRaw(odd?.name, "server")}:${logRaw(odd?.status, "no_status")}` : `servers:${servers?.length ?? "none"}`;
      return sink.violation("The agent was stopped: it reported a tool outside Stash House.", detail);
    }
    return sink.init(names, SESSION_RE.test(str(e.session_id)) ? e.session_id : null, e.tools);
  }
  if (e.type === "stream_event") {
    const ev = e.event;
    if (ev?.type === "message_start") state.synthetic = ev.message?.model === "<synthetic>";
    // A <synthetic> message's text is published from its full entry, never from deltas (fixback D item 3).
    else if (state.synthetic) return;
    if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta" && typeof ev.delta.text === "string" && ev.delta.text) sink.delta(ev.delta.text);
    return;
  }
  if (e.type === "assistant") {
    // The CLI writes this entry into a session cut off after a tool result; it is not the model's reply (E3).
    if (e.message?.model === "<synthetic>" && isSyntheticFiller(e.message.content)) {
      state.filler = true;
      return;
    }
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
    const filler = str(e.result).trim() === SYNTHETIC_FILLER;
    return sink.done(filler ? "" : str(e.result), filler || (state.filler && !str(e.result).trim()));
  }
  // Anything else (rate_limit_event, ...) carries no tool or text; the runner still refuses every call before init.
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
        env: childEnv(),
        cwd: i.workRoot,
        stdin: i.prompt,
      },
      handle: handleClaude,
    };
  },
};
