/**
 * Gemini 4 Neon through the Antigravity CLI (`agy`) on Devin's Ultra subscription. The :11458 proxy answers "tool
 * execution disabled" (proved 2026-12-07), so this runs the CLI with an isolated HOME per conversation:
 *   <work>/agy/<conversationId>/
 *     .gemini/config/config.json     review-every-step preset, terminal auto-run off, sandbox on, files outside the
 *                                     workspace denied; allow grants only for mcp(stash/<tool>); deny grants for every
 *                                     command, file read/write, URL read and download (agy ignores unsandboxed(*))
 *     .gemini/config/hooks.json      PreToolUse hook on every tool: allow only mcp_stash_<tool> of this scope
 *     .gemini/config/mcp_config.json the stash MCP server only (guarded), its tools eager
 *     .gemini/GEMINI.md              the fixed rules (never in the user turn)
 *     .gemini/antigravity-cli/settings.json  trusted workspace = work/
 *     Library/Keychains              symlink to ~/Library/Keychains (agy signs in through the login Keychain)
 *     work/                          cwd
 *   process settings: PATH, HOME=<that home>, USER, LOGNAME, SHELL, TMPDIR, LANG only. The real binary is called
 *   (never the `agy` shell alias, which adds --dangerously-skip-permissions).
 *   argv: --input-format stream-json --output-format stream-json --model <id> --disable-slash-commands --sandbox
 *         --print-timeout <s>s [--conversation <id>]       stdin: one {"event":"user",...} line
 * agy has ~60 built-in tools it cannot drop. The barriers are: the deny grants (commands, files, URLs), the hook (all
 * tools, including search_web, which has no grant of its own) and this driver, which stops the run on the first
 * step that names a tool other than mcp_stash_*. The last one is a monitor: it reacts when the step starts.
 */
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGENT_MCP_NAME, AGENT_TOOL_NAMES, type AgentToolName } from "@stash/schema";
import { agentServerConfig } from "../config";
import { guarded, logRaw, SESSION_RE, str, type Driver, type DriverInput, type Sink } from "./types";

const PREFIX = `mcp_${AGENT_MCP_NAME}_`;
const KNOWN = new Set<string>(AGENT_TOOL_NAMES);
const ENV_KEYS = ["PATH", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG"];
const q = JSON.stringify;
/** One POSIX shell word: single quotes, with each embedded quote closed, escaped and reopened. */
export const shellWord = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

/** Permission grants: the stash tools of this scope, nothing else. */
export function agyConfig(tools: readonly AgentToolName[]) {
  return {
    userSettings: {
      permissionPreset: "AGENT_PERMISSION_PRESET_REQUEST_REVIEW",
      autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_OFF",
      nonWorkspaceFileAccessPolicy: "AGENT_SETTING_POLICY_DENY",
      enableTerminalSandbox: true,
      globalPermissionGrants: {
        allow: tools.map((t) => `mcp(${AGENT_MCP_NAME}/${t})`),
        deny: [
          "command(*)",
          "write_file(*)",
          "read_file(*)",
          "read_url(*)",
          "write_file(/)",
          "read_file(/)",
          "download_url(*)",
          "execute_url(*)",
        ],
      },
    },
  };
}

/** The PreToolUse hook: a node script that allows only the listed agy tool names. */
export function agyHookScript(tools: readonly AgentToolName[]): string {
  const names = q(tools.map((t) => `${PREFIX}${t}`));
  return [
    `const ok = new Set(${names});`,
    `let s = "";`,
    `process.stdin.setEncoding("utf8").on("data", (d) => { if (s.length < 1e6) s += d; }).on("end", () => {`,
    `  let name = "";`,
    `  try { name = String(JSON.parse(s)?.toolCall?.name ?? ""); } catch {}`,
    `  process.stdout.write(JSON.stringify(ok.has(name) ? { decision: "allow" } : { decision: "deny", reason: "Only the stash tools are available." }) + "\\n");`,
    `});`,
    "",
  ].join("\n");
}

function writeHome(i: DriverInput, home: string): string {
  const gem = join(home, ".gemini");
  const conf = join(gem, "config");
  const cli = join(gem, "antigravity-cli");
  const work = join(home, "work");
  for (const d of [home, gem, conf, cli, work, join(home, "Library")]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const keychains = join(home, "Library", "Keychains");
  if (!existsSync(keychains)) symlinkSync(join(homedir(), "Library", "Keychains"), keychains);
  const tools = [...i.allowed];
  const mcp = guarded(i.mcp);
  const hook = join(conf, "stash-hook.mjs");
  const w = (p: string, body: string) => writeFileSync(p, body, { mode: 0o600 });
  w(join(conf, "config.json"), q(agyConfig(tools), null, 2));
  w(hook, agyHookScript(tools));
  w(
    join(conf, "hooks.json"),
    q({ "stash-only": { PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: `${shellWord(process.execPath)} ${shellWord(hook)}`, timeout: 10 }] }] } }, null, 2),
  );
  w(
    join(conf, "mcp_config.json"),
    q({ mcpServers: { [AGENT_MCP_NAME]: { command: mcp.command, args: mcp.args, env: mcp.env, tools: Object.fromEntries(tools.map((t) => [t, { eager: true }])) } } }, null, 2),
  );
  w(join(cli, "settings.json"), q({ trustedWorkspaces: [work] }, null, 2));
  w(join(gem, "GEMINI.md"), `${i.system}\n`);
  return work;
}

/** Map agy stream-json events. Text arrives as deltas per step; a finished response step becomes one text event. */
export function handleAgy(model: string, configured: readonly AgentToolName[]) {
  const texts = new Map<number, string>();
  const started = new Set<number>();
  return (e: any, sink: Sink): void => {
    if (!e || typeof e !== "object") return;
    if (e.event === "init") {
      const init = e.init ?? {};
      if (init.model !== model) return sink.violation("The agent was stopped: it did not start the chosen model.");
      const sent: unknown[] = Array.isArray(init.tools) ? init.tools : [];
      const all: string[] = sent.map(String);
      // Built-ins are denied by grants and the hook; any other MCP server is a violation.
      const mcp = all.filter((t) => t.startsWith("mcp_"));
      const mcpSent = sent.filter((_, k) => all[k]!.startsWith("mcp_")); // for the log only
      const names = mcp.map((t) => (t.startsWith(PREFIX) && KNOWN.has(t.slice(PREFIX.length)) ? t.slice(PREFIX.length) : t));
      // agy connects MCP servers after init, so init usually lists built-ins only (seen 2026-12-07). Then the
      // inventory is the stash tools this driver wrote into mcp_config.json; every tool step is still checked.
      const id = str(e.conversation_id);
      return names.length ? sink.init(names, SESSION_RE.test(id) ? id : null, mcpSent) : sink.init([...configured], SESSION_RE.test(id) ? id : null);
    }
    if (e.event === "step_update") {
      const s = e.step_update ?? {};
      const idx = Number(s.step_index);
      const toolName = str(s.tool_name) || str(s.tool_info?.name) || str(s.tool_call?.name) || str(s.toolCall?.name);
      const toolLike = s.step_type === "tool" || !!toolName || (s.tool_info && typeof s.tool_info === "object") || !!s.tool_call || !!s.toolCall;
      if (toolLike) {
        // Every call is keyed by its step index; a step without one cannot be tracked, so it stops the run.
        const sentName = [s.tool_name, s.tool_info?.name, s.tool_call?.name, s.toolCall?.name].find((v) => v !== undefined && v !== null && v !== "");
        const detail = toolName || logRaw(sentName, str(s.step_type) || "step");
        if (!Number.isInteger(idx) || idx < 0) return sink.violation("The agent was stopped: it reported a tool step it could not account for.", detail);
        if (!toolName.startsWith(PREFIX)) return sink.violation("The agent was stopped: it reached for a tool outside Stash House.", detail);
        const bare = toolName.slice(PREFIX.length);
        const callId = `step_${idx}`;
        if (!started.has(idx)) {
          started.add(idx);
          sink.toolCall(callId, KNOWN.has(bare) ? (bare as AgentToolName) : null, s.tool_info?.parameters ?? {}, toolName);
        }
        if (s.state === "DONE" || s.state === "ERROR") {
          const err = s.tool_info?.error;
          const ok = s.state === "DONE" && !err;
          sink.toolResult(callId, ok, ok ? str(s.tool_info?.output) : str(err?.message));
        }
        return;
      }
      if (s.step_type === "agent_response") {
        const d = str(s.text_delta);
        if (d) {
          texts.set(idx, (texts.get(idx) ?? "") + d);
          sink.delta(d);
        }
        if (s.state === "DONE") {
          const t = texts.get(idx) ?? "";
          texts.delete(idx);
          if (t.trim()) sink.text(t);
        }
      }
      return;
    }
    if (e.event === "result") {
      const r = e.result ?? {};
      const id = str(r.conversation_id);
      if (SESSION_RE.test(id)) sink.session(id);
      if (r.status !== "SUCCESS") return sink.error(/^[A-Z_]{1,24}$/.test(str(r.status)) ? r.status : "result");
      return sink.done(str(r.response));
    }
  };
}

export const agyDriver: Driver = {
  label: "Antigravity CLI",
  async prepare(i) {
    const cfg = agentServerConfig();
    const home = join(i.workRoot, "agy", i.conversationId);
    const work = writeHome(i, home);
    const runEnv: Record<string, string> = { HOME: home };
    for (const k of ENV_KEYS) if (process.env[k]) runEnv[k] = process.env[k]!;
    const seconds = Math.max(30, Math.round(cfg.runTimeoutMs / 1000));
    return {
      launch: {
        bin: cfg.agyBin,
        args: [
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--model",
          i.model,
          "--disable-slash-commands",
          "--sandbox",
          "--print-timeout",
          `${seconds}s`,
          ...(i.resume ? ["--conversation", i.resume] : []),
        ],
        env: runEnv as unknown as NodeJS.ProcessEnv,
        cwd: work,
        stdin: `${q({ event: "user", message: { role: "user", content: i.prompt } })}\n`,
      },
      handle: handleAgy(i.model, [...i.allowed]),
    };
  },
};
