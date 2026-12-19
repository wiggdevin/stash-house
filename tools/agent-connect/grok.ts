/** Grok Build companion driver with isolated workspace, config, and tool inventory. */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { childEnv, guarded, type Driver, type DriverInput, type Sink } from "../../apps/web/src/agent-server/drivers/types";
import type { AgentToolName } from "../../packages/schema/src/telemetry";

const q = JSON.stringify, PREFIX = "stash__";
const COMPAT_VENDORS = ["claude", "cursor", "codex"], COMPAT_CELLS = ["skills", "rules", "agents", "mcps", "hooks", "sessions"];
const WRAPPERS = new Set(["search_tool", "use_tool"]), DENY_BUILTINS = ["Bash", "Read", "Edit", "Grep", "WebFetch", "WebSearch"];
type Inspect = { mcpServers?: { name?: string; compatibilityStatus?: string }[]; plugins?: { name?: string; enabled?: boolean }[]; hooks?: { compatibilityStatus?: string }[]; projectInstructions?: { compatibilityStatus?: string }[] };

const config = (i: DriverInput, plugins: string[] = []) => {
  const m = guarded(i.mcp);
  return [
    "[auth]", "disable_api_key_auth = true", "[managed_mcps]", "enabled = false", "gateway_tools_enabled = false",
    "[cli]", "use_leader = false", "[harness]", "disable_workspace_teleport = true", "[telemetry]", "otel_enabled = false", "trace_upload = false",
    ...COMPAT_VENDORS.flatMap(v => [`[compat.${v}]`, ...COMPAT_CELLS.map(c => `${c} = false`)]),
    "[plugins]", `disabled = ${q(plugins)}`, "[mcp_servers.stash]", `command = ${q(m.command)}`, `args = ${q(m.args)}`,
    "[mcp_servers.stash.env]", ...Object.entries(m.env).map(([k, v]) => `${q(k)} = ${q(v)}`), "",
  ].join("\n");
};

export function verifyGrokIsolation(info: Inspect) {
  const active = <T extends { compatibilityStatus?: string }>(v?: T[]) => Array.isArray(v) ? v.filter(x => x.compatibilityStatus !== "disabled") : null;
  const servers = active(info.mcpServers), hooks = active(info.hooks), rules = active(info.projectInstructions);
  if (!servers || servers.length !== 1 || servers[0]?.name !== "stash" || !hooks || hooks.length || !rules || rules.length || !Array.isArray(info.plugins) || info.plugins.some(p => p.enabled !== false))
    throw Error("Grok configuration is not isolated");
}

const inspect = (bin: string, env: NodeJS.ProcessEnv, cwd: string, leader: string, i: DriverInput) => new Promise<Inspect>((resolve, reject) => {
  const p = spawn(bin, ["--leader-socket", leader, "inspect", "--json"], { env, cwd, stdio: ["ignore", "pipe", "ignore"], detached: true });
  i.own.add(p); let out = "", failed = false;
  const kill = () => { try { if (p.pid) process.kill(-p.pid, "SIGKILL"); } catch {} };
  const stop = () => { failed = true; kill(); }, timer = setTimeout(stop, 15000);
  p.stdout?.setEncoding("utf8").on("data", d => { if (out.length + d.length > 2 * 1024 * 1024) stop(); else out += d; });
  p.on("error", () => { clearTimeout(timer); i.own.delete(p); reject(Error("Grok inspection failed")); });
  p.on("close", code => { clearTimeout(timer); kill(); i.own.delete(p); try { if (failed || code !== 0 || i.stopped()) throw Error(); resolve(JSON.parse(out)); } catch { reject(Error("Grok inspection failed")); } });
});

export function handleGrok(allowed: ReadonlySet<AgentToolName>) {
  let initialized = false, text = "";
  const started = new Set<string>(), discovery = new Set<string>();
  return (e: any, sink: Sink): void => {
    if (!e || typeof e !== "object") return;
    if (e.type === "available_commands") {
      if (!Array.isArray(e.tools)) return sink.violation("Grok did not report its tool inventory.");
      const names: string[] = e.tools.map((t: any) => typeof t === "string" ? t : typeof t?.name === "string" ? t.name : "");
      const bare = names.filter(n => n.startsWith(PREFIX)).map(n => n.slice(PREFIX.length));
      if (names.some(n => !WRAPPERS.has(n) && !(n.startsWith(PREFIX) && allowed.has(n.slice(PREFIX.length) as AgentToolName)))) return sink.violation("Grok exposed a tool outside Stash House.");
      if (bare.length && !initialized) { initialized = true; sink.init(bare, null); }
    } else if (e.type === "text") {
      if (typeof e.data === "string") { if (text.length + e.data.length > 32000) return sink.violation("Grok response was too long."); text += e.data; }
    } else if (e.type === "tool_call") {
      if (!initialized) return sink.violation("Grok called a tool before its inventory was checked.");
      if (e.toolName === "search_tool") { if (typeof e.toolCallId !== "string") return sink.violation("Grok reported an invalid discovery request."); discovery.add(e.toolCallId); return; }
      const target = e.toolName === "use_tool" ? e.rawInput?.tool_name : e.toolName;
      const name = typeof target === "string" && target.startsWith(PREFIX) ? target.slice(PREFIX.length) : "";
      if (!allowed.has(name as AgentToolName) || typeof e.toolCallId !== "string") return sink.violation("Grok requested a tool outside Stash House.");
      started.add(e.toolCallId); sink.toolCall(e.toolCallId, name as AgentToolName, e.toolName === "use_tool" ? e.rawInput?.tool_input ?? {} : e.rawInput ?? {});
    } else if (e.type === "tool_call_update") {
      if (discovery.has(e.toolCallId)) return;
      if (!started.has(e.toolCallId)) return sink.violation("Grok reported an unknown tool call.");
      if (e.status === "completed" || e.status === "failed") sink.toolResult(e.toolCallId, e.status === "completed", "");
    } else if (e.type === "end") { if (!initialized || e.stopReason !== "end_turn") return sink.error("Grok did not complete the turn"); sink.done(text); }
    else if (e.type === "error") sink.error("Grok reported an error");
    else if (e.toolName !== undefined || e.toolCallId !== undefined) sink.violation("Grok reported an unrecognized tool event.");
  };
}

export const grokDriver: Driver = {
  label: "Grok Build CLI",
  async prepare(i) {
    if (i.model !== "grok-4.7") throw Error("Unsupported Grok model");
    const login = join(homedir(), ".grok", "auth.json");
    if (!existsSync(login)) throw Error("Sign in to Grok Build locally first");
    const bin = process.env.STASH_GROK_BIN || [join(homedir(), "bin", "grok-subscription"), "/opt/homebrew/bin/grok", join(homedir(), ".grok", "bin", "grok")].find(existsSync);
    if (!bin) throw Error("Install Grok Build locally first");
    const home = join(i.workRoot, "grok-home"), work = join(i.workRoot, "grok-work"), leader = join(i.workRoot, "l.sock");
    mkdirSync(home, { mode: 0o700 }); mkdirSync(work, { mode: 0o700 }); symlinkSync(login, join(home, "auth.json"));
    const env = childEnv(process.env, { GROK_HOME: home, GROK_DISABLE_API_KEY_AUTH: "1", GROK_MANAGED_MCPS_ENABLED: "false", GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED: "false" });
    delete env.CLAUDE_CONFIG_DIR;
    for (const v of COMPAT_VENDORS) for (const c of COMPAT_CELLS) env[`GROK_${v.toUpperCase()}_${c.toUpperCase()}_ENABLED`] = "false";
    const file = join(home, "config.toml"), write = (p: string, b: string) => writeFileSync(p, b, { mode: 0o600 });
    write(file, config(i));
    const first = await inspect(bin, env, work, leader, i);
    if (!Array.isArray(first.plugins)) throw Error("Grok plugin inventory is unavailable");
    write(file, config(i, first.plugins.filter(p => p.enabled === true).map(p => p.name).filter((n): n is string => typeof n === "string" && n.length > 0)));
    verifyGrokIsolation(await inspect(bin, env, work, leader, i));
    if (i.stopped()) throw Error("Stopped");
    const prompt = join(i.workRoot, "grok-prompt.txt"), system = join(i.workRoot, "grok-system.txt");
    write(prompt, i.prompt); write(system, i.system + "\nWhen using Grok tool discovery and dispatch, use the exact fully qualified Stash tool name with the stash__ prefix (for example stash__search_library). Never send a bare name to use_tool.");
    return {
      launch: { bin, args: ["--leader-socket", leader, "-m", i.model, "--no-subagents", "--no-memory", "--no-plan", "--disable-web-search", "--tools", "search_tool,use_tool", "--permission-mode", "dontAsk", "--sandbox", "read-only", ...DENY_BUILTINS.flatMap(n => ["--deny", n]), ...Array.from(i.allowed).flatMap(n => ["--allow", `MCPTool(${PREFIX}${n})`]), "--max-turns", "30", "--verbatim", "--output-format", "streaming-json", "--system-prompt-file", system, "--prompt-file", prompt], env, cwd: work, stdin: "" },
      handle: handleGrok(i.allowed),
    };
  },
};
