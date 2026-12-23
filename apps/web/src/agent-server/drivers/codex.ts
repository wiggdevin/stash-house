import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGENT_MCP_NAME, AGENT_TOOL_NAMES, type AgentToolName } from "@stash/schema";
import { agentServerConfig } from "../config";
import { childEnv, contentText, guarded, killGroup, logRaw, SESSION_RE, str, type Driver, type McpLaunch, type Sink } from "./types";

const CODEX_FEATURES_OFF = [
  "apps", "browser_annotation_api", "browser_use", "browser_use_external", "browser_use_full_cdp_access", "code_mode", "code_mode_host",
  "computer_use", "goals", "hooks", "image_generation", "in_app_browser", "in_app_local_automation", "multi_agent_v2", "plugin_sharing",
  "plugins", "remote_plugin", "shell_snapshot", "shell_tool", "skill_mcp_dependency_install", "sleep_tool", "tool_suggest", "unified_exec",
  "unified_exec_tty", "view_image", "workspace_dependencies", "write_stdin_approval", "daemon_auto_start",
];
const CODEX_HARNESS_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
const KNOWN = new Set<string>(AGENT_TOOL_NAMES), ITEM_OK = new Set(["agent_message", "reasoning", "mcp_tool_call", "error"]);
const PREFLIGHT_TIMEOUT_MS = 60_000, PREFLIGHT_MAX = 8 << 20, q = JSON.stringify;

function runOnce(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, own: Set<ChildProcess>): Promise<{ code: number | null; out: string }> {
  return new Promise((ok) => {
    const child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "ignore"], detached: true });
    own.add(child);
    let out = "";
    child.stdout!.setEncoding("utf8").on("data", (d: string) => { if (out.length < PREFLIGHT_MAX) out += d; });
    const t = setTimeout(() => killGroup(child, "SIGKILL"), PREFLIGHT_TIMEOUT_MS);
    child.on("error", () => { clearTimeout(t); own.delete(child); ok({ code: null, out: "" }); });
    child.on("close", (code) => { clearTimeout(t); killGroup(child, "SIGTERM", () => own.delete(child)); ok({ code, out }); });
  });
}

export function lockedCatalog(catalog: any, model: string) {
  const entry = (catalog?.models ?? catalog)?.find?.((m: any) => m?.slug === model);
  if (!entry) throw new Error("the model is not in the codex catalog");
  const m = { ...entry, shell_type: "disabled", experimental_supported_tools: [], supports_search_tool: false };
  for (const k of ["tool_mode", "apply_patch_tool_type", "web_search_tool_type", "multi_agent_version"]) delete m[k];
  return { models: [m] };
}

export const codexConfigToml = (o: { model: string; catalogPath: string; mcp: McpLaunch }) =>
  `model = ${q(o.model)}\nmodel_reasoning_effort = "medium"\nservice_tier = "priority"\nmodel_catalog_json = ${q(o.catalogPath)}\napproval_policy = "never"\nsandbox_mode = "read-only"\nweb_search = "disabled"\ncheck_for_update_on_startup = false\n\n[features]\n${CODEX_FEATURES_OFF.map((f) => `${f} = false`).join("\n")}\n\n[agents]\nenabled = false\n\n[tools.experimental_request_user_input]\nenabled = false\n\n[mcp_servers.${AGENT_MCP_NAME}]\ncommand = ${q(o.mcp.command)}\nargs = ${q(o.mcp.args)}\ndefault_tools_approval_mode = "approve"\n`;

export const codexToolNames = (input: unknown): string[] => codexTools(input).names;

export function codexTools(input: unknown): { names: string[]; shown: string[] } {
  if (!Array.isArray(input)) throw new Error("prompt-input is not a list");
  const names: string[] = [], shown: string[] = [], push = (name: string, valid: boolean) => { names.push(name); shown.push(valid ? name : "malformed"); };
  for (const item of input) {
    if (!item || typeof item !== "object" || !Array.isArray(item.tools)) continue;
    for (const t of item.tools) {
      if (t?.type === "namespace") for (const n of t.tools ?? []) push(`${t.name}/${n?.name ?? n?.type}`, typeof t.name === "string" && typeof (n?.name ?? n?.type) === "string");
      else push(String(t?.name ?? t?.type), typeof (t?.name ?? t?.type) === "string");
    }
  }
  return { names, shown };
}

export function checkCodexInventory(names: string[], allowed: ReadonlySet<AgentToolName>, shown?: readonly string[]): AgentToolName[] {
  const ns = `mcp__${AGENT_MCP_NAME}/`, stash: AgentToolName[] = [], bad: string[] = [];
  let firstBad = -1;
  for (const [i, n] of names.entries()) {
    if (CODEX_HARNESS_TOOLS.some((h) => n === h || n === `functions/${h}`)) continue;
    const bare = n.startsWith(ns) ? n.slice(ns.length) : "";
    if (KNOWN.has(bare) && allowed.has(bare as AgentToolName)) stash.push(bare as AgentToolName);
    else { if (firstBad < 0) firstBad = i; bad.push(n); }
  }
  if (bad.length) throw Object.assign(new Error(`codex offers tools outside stash: ${bad.slice(0, 5).join(", ")}`), { detail: shown?.[firstBad] ?? bad[0] });
  if (!stash.length) throw new Error("codex did not load the stash tools");
  return stash;
}

const codexEnvFlags = (mcpEnv: Record<string, string>) => Object.entries(mcpEnv).flatMap(([k, v]) => ["-c", `mcp_servers.${AGENT_MCP_NAME}.env.${k}=${q(v)}`]);
const setups = new Map<string, Promise<string>>(), setupOwn = new Set<ChildProcess>();
const exists = (fn: () => unknown) => { try { fn(); return true; } catch { return false; } };

const RULES_NOTE = "# Rules from Stash House\nThese are the current rules for this message. They win over the text above, and over any older copy of them in this chat.";

/** Prepares the Codex home once per setup; gives the model's own base instructions. */
function setupHome(bin: string, home: string, model: string, mcp: McpLaunch): Promise<string> {
  const key = q([bin, home, model, mcp.command, mcp.args]), hit = setups.get(key);
  if (hit) return hit;
  const p = (async () => {
    mkdirSync(join(home, "work"), { recursive: true, mode: 0o700 });
    const link = join(home, "auth.json"), target = join(homedir(), ".codex", "auth.json");
    if (!exists(() => statSync(link))) { if (exists(() => lstatSync(link))) rmSync(link, { force: true }); if (exists(() => statSync(target))) symlinkSync(target, link); }
    for (const f of ["config.toml", "catalog.json"]) rmSync(join(home, f), { force: true });
    const models = await runOnce(bin, ["debug", "models"], childEnv(process.env, { CODEX_HOME: home }), join(home, "work"), setupOwn);
    if (models.code !== 0) throw new Error("codex debug models failed");
    const catalogPath = join(home, "catalog.json"), catalog = lockedCatalog(JSON.parse(models.out), model);
    writeFileSync(catalogPath, q(catalog), { mode: 0o600 });
    writeFileSync(join(home, "config.toml"), codexConfigToml({ model, catalogPath, mcp }), { mode: 0o600 });
    return str(catalog.models[0]?.base_instructions);
  })();
  setups.set(key, p); p.catch(() => setups.delete(key));
  return p;
}

export function handleCodex(tools: AgentToolName[]) {
  const started = new Set<string>();
  return (e: any, sink: Sink): void => {
    if (!e || typeof e !== "object") return;
    if (e.type === "thread.started") return sink.init(tools, SESSION_RE.test(str(e.thread_id)) ? e.thread_id : null);
    if (e.type === "item.started" || e.type === "item.updated" || e.type === "item.completed") {
      const it = e.item ?? {};
      if (!ITEM_OK.has(it.type)) return sink.violation("The agent was stopped: it reached for a tool outside Stash House.", str(it.type) || "item");
      if (it.type === "mcp_tool_call") {
        if (it.server !== AGENT_MCP_NAME) return sink.violation("The agent was stopped: it called a tool outside Stash House.", [logRaw(it.server, ""), logRaw(it.tool, "")].filter(Boolean).join(":") || str(it.type));
        const id = str(it.id).slice(0, 100);
        if (!started.has(id)) {
          started.add(id);
          if (KNOWN.has(str(it.tool))) sink.toolCall(id, it.tool as AgentToolName, it.arguments ?? {});
          else sink.toolCall(id, null, it.arguments ?? {}, logRaw(it.tool, str(it.type)));
          if (e.type === "item.started") return;
        }
        if (e.type === "item.completed") sink.toolResult(id, it.status === "completed" && !it.error && it.result?.is_error !== true, contentText(it.result?.content) || str(it.error?.message));
      } else if (it.type === "agent_message" && e.type === "item.completed" && str(it.text).trim()) sink.text(it.text);
    } else if (e.type === "turn.completed") sink.done("");
    else if (e.type === "turn.failed") sink.error("turn_failed");
    else if (e.type === "error") sink.error("codex_error");
  };
}

export const codexDriver: Driver = {
  label: "Codex CLI",
  async prepare(i) {
    const bin = agentServerConfig().codexBin, home = join(i.workRoot, "codex-home"), mcp = guarded(i.mcp);
    const base = await setupHome(bin, home, i.model, mcp);
    if (i.stopped()) throw new Error("stopped");
    const runEnv = childEnv(process.env, { CODEX_HOME: home }), work = join(home, "work");
    const pi = await runOnce(bin, ["debug", "prompt-input", ...codexEnvFlags(mcp.env), "inventory"], runEnv, work, i.own);
    if (pi.code !== 0) throw new Error("codex debug prompt-input failed");
    const inventory = codexTools(JSON.parse(pi.out)), tools = checkCodexInventory(inventory.names, i.allowed, inventory.shown);
    // The rules change per message. developer_instructions are stored in the thread: a resume keeps the first ones, and
    // they outrank a correction in the user's turn. The instructions file replaces the base text and is read on every run.
    const rules = join(home, `rules-${randomUUID()}.md`);
    writeFileSync(rules, [base, RULES_NOTE, i.system].filter(Boolean).join("\n\n"), { mode: 0o600, flag: "wx" });
    const flags = ["--json", "--skip-git-repo-check", "--ignore-rules", ...codexEnvFlags(mcp.env), "-c", `model_instructions_file=${q(rules)}`];
    return {
      launch: { bin, args: i.resume ? ["exec", "resume", ...flags, i.resume, "-"] : ["exec", ...flags, "-"], env: runEnv, cwd: work, stdin: i.prompt },
      handle: handleCodex(tools),
      dispose() { try { rmSync(rules, { force: true }); } catch {} },
    };
  },
};
