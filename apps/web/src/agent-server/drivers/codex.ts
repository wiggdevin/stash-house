/**
 * GPT-6.2 Sol through `codex exec --json` on the user's ChatGPT/Codex login, priority ("Fast") tier. Never
 * api.openai.com. Port of morphic-studio-clone copilot.ts (codexPlan, lockedCatalog, codexConfigToml, inventory).
 *
 * The :11456 proxy cannot run a tool loop (proved 2026-12-07: a tool turn came back as end_turn with no text), so this
 * runs the CLI:
 *   - an isolated CODEX_HOME (<work>/codex-home, mode 700) whose auth.json is a symlink to ~/.codex/auth.json (a token
 *     refresh must reach the real login); this code never reads it.
 *   - a locked model catalog: shell disabled, no experimental tools, no search tool, no apply_patch, no web search, no
 *     sub-agents; harness features off; approval never, read-only sandbox; the only MCP server is stash (guarded).
 *   - before every run `codex debug prompt-input` lists the exact tools the model would get with this run's MCP
 *     settings; anything but stash tools of this scope and the three MCP resource readers fails the run closed.
 *   - the stream itself: an item that is not a message, reasoning or a stash MCP call stops the run.
 *   argv: exec [resume] --json --skip-git-repo-check --ignore-rules -c mcp_servers.stash.env.K=<v>...
 *         -c developer_instructions=<rules> [<thread id>] -      (the user turn on stdin)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { lstatSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGENT_MCP_NAME, AGENT_TOOL_NAMES, type AgentToolName } from "@stash/schema";
import { agentServerConfig } from "../config";
import { childEnv, contentText, guarded, logRaw, SESSION_RE, str, type Driver, type McpLaunch, type Sink } from "./types";

/** Features turned off in the isolated config: everything that runs code, reads the web or adds tools. */
export const CODEX_FEATURES_OFF = [
  "apps", "browser_annotation_api", "browser_use", "browser_use_external", "browser_use_full_cdp_access", "code_mode", "code_mode_host",
  "computer_use", "goals", "hooks", "image_generation", "in_app_browser", "in_app_local_automation", "multi_agent_v2", "plugin_sharing",
  "plugins", "remote_plugin", "shell_snapshot", "shell_tool", "skill_mcp_dependency_install", "sleep_tool", "tool_suggest", "unified_exec",
  "unified_exec_tty", "view_image", "workspace_dependencies", "write_stdin_approval", "daemon_auto_start",
];
/** Tools Codex shows besides the stash ones: MCP resource readers, which reach only configured servers (stash). */
const CODEX_HARNESS_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
const KNOWN = new Set<string>(AGENT_TOOL_NAMES);
/** Item types a stash-only run may produce. Anything else (command_execution, file_change, web_search...) stops it. */
const ITEM_OK = new Set(["agent_message", "reasoning", "mcp_tool_call", "error"]);
const PREFLIGHT_TIMEOUT_MS = 60_000;
const PREFLIGHT_MAX = 8 << 20;
const q = JSON.stringify;

/** Run a short codex command to completion in its own group; it sits in `own` until it exits so a stop can kill it. */
function runOnce(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, own: Set<ChildProcess>): Promise<{ code: number | null; out: string }> {
  return new Promise((ok) => {
    const child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "ignore"], detached: true });
    own.add(child);
    let out = "";
    const kill = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        /* already gone */
      }
    };
    child.stdout!.setEncoding("utf8").on("data", (d: string) => {
      if (out.length < PREFLIGHT_MAX) out += d;
    });
    const t = setTimeout(() => kill("SIGKILL"), PREFLIGHT_TIMEOUT_MS);
    child.on("error", () => {
      clearTimeout(t);
      own.delete(child);
      ok({ code: null, out: "" });
    });
    child.on("close", (code) => {
      clearTimeout(t);
      // Reap the rest of the group; a member that ignores SIGTERM gets SIGKILL. The child stays in `own` until then,
      // so a stop in between still kills its group.
      kill("SIGTERM");
      setTimeout(() => {
        kill("SIGKILL");
        own.delete(child);
      }, 2000).unref();
      ok({ code, out });
    });
  });
}

/** The model's catalog entry with code mode, shell, apply_patch, web search, sub-agents and experimental tools removed. */
export function lockedCatalog(catalog: any, model: string) {
  const entry = (catalog?.models ?? catalog)?.find?.((m: any) => m?.slug === model);
  if (!entry) throw new Error("the model is not in the codex catalog");
  const m = { ...entry, shell_type: "disabled", experimental_supported_tools: [], supports_search_tool: false };
  for (const k of ["tool_mode", "apply_patch_tool_type", "web_search_tool_type", "multi_agent_version"]) delete m[k];
  return { models: [m] };
}

export function codexConfigToml(o: { model: string; catalogPath: string; mcp: McpLaunch }) {
  return [
    `model = ${q(o.model)}`,
    'model_reasoning_effort = "medium"',
    // the user's rule: GPT always runs on the priority ("Fast") tier.
    'service_tier = "priority"',
    `model_catalog_json = ${q(o.catalogPath)}`,
    'approval_policy = "never"',
    'sandbox_mode = "read-only"',
    'web_search = "disabled"',
    "check_for_update_on_startup = false",
    "",
    "[features]",
    ...CODEX_FEATURES_OFF.map((f) => `${f} = false`),
    "",
    "[agents]",
    "enabled = false",
    "",
    "[tools.experimental_request_user_input]",
    "enabled = false",
    "",
    `[mcp_servers.${AGENT_MCP_NAME}]`,
    `command = ${q(o.mcp.command)}`,
    `args = ${q(o.mcp.args)}`,
    // Under approval_policy=never Codex declines MCP calls it would have asked about; the stash tools are the job.
    'default_tools_approval_mode = "approve"',
    "",
  ].join("\n");
}

/** Tool names from `codex debug prompt-input` JSON: top-level names, and `namespace/name` inside namespaces. */
export function codexToolNames(input: unknown): string[] {
  return codexTools(input).names;
}

/**
 * `names` as above (the allowlist input, unchanged); `shown`, index-aligned, for the server log only: `malformed` where
 * a part of the name was not a string.
 */
export function codexTools(input: unknown): { names: string[]; shown: string[] } {
  if (!Array.isArray(input)) throw new Error("prompt-input is not a list");
  const names: string[] = [];
  const shown: string[] = [];
  const ok = (v: unknown) => typeof v === "string";
  for (const item of input) {
    // Every section that carries tools counts, whatever its type: an unknown section fails the allowlist, not skips it.
    if (!item || typeof item !== "object" || !Array.isArray(item.tools)) continue;
    for (const t of item.tools) {
      if (t?.type === "namespace")
        for (const n of t.tools ?? []) {
          const name = `${t.name}/${n?.name ?? n?.type}`;
          names.push(name);
          shown.push(ok(t.name) && ok(n?.name ?? n?.type) ? name : "malformed");
        }
      else {
        const name = String(t?.name ?? t?.type);
        names.push(name);
        shown.push(ok(t?.name ?? t?.type) ? name : "malformed");
      }
    }
  }
  return { names, shown };
}

/**
 * Fail closed: every tool is a stash tool of this scope or an MCP resource reader, and stash tools are present.
 * Returns the bare stash tool names.
 */
export function checkCodexInventory(names: string[], allowed: ReadonlySet<AgentToolName>, shown?: readonly string[]): AgentToolName[] {
  const ns = `mcp__${AGENT_MCP_NAME}/`;
  const stash: AgentToolName[] = [];
  const bad: string[] = [];
  let firstBad = -1;
  for (const [i, n] of names.entries()) {
    if (CODEX_HARNESS_TOOLS.some((h) => n === h || n === `functions/${h}`)) continue;
    const bare = n.startsWith(ns) ? n.slice(ns.length) : "";
    if (KNOWN.has(bare) && allowed.has(bare as AgentToolName)) stash.push(bare as AgentToolName);
    else {
      if (firstBad < 0) firstBad = i;
      bad.push(n);
    }
  }
  // `detail` is the first offending name, for the server log only.
  if (bad.length) throw Object.assign(new Error(`codex offers tools outside stash: ${bad.slice(0, 5).join(", ")}`), { detail: shown?.[firstBad] ?? bad[0] });
  if (!stash.length) throw new Error("codex did not load the stash tools");
  return stash;
}

const codexEnvFlags = (mcpEnv: Record<string, string>) =>
  Object.entries(mcpEnv).flatMap(([k, v]) => ["-c", `mcp_servers.${AGENT_MCP_NAME}.env.${k}=${q(v)}`]);

/** One setup per home, model and MCP command (static for the server's life); a failure is retried next run. */
const setups = new Map<string, Promise<void>>();
/**
 * Setup children belong to no run: a shared setup must not die because the first run that asked for it was stopped.
 * They end on their own timeout.
 */
const setupOwn = new Set<ChildProcess>();

/** Point `link` at `target`, replacing a dangling or stale link; never follows or reads the target. */
function relink(link: string, target: string) {
  let present = false;
  try {
    lstatSync(link);
    present = true;
  } catch {
    /* none */
  }
  let live = false;
  try {
    statSync(target);
    live = true;
  } catch {
    /* no login */
  }
  if (present) {
    let resolves = false;
    try {
      statSync(link);
      resolves = true;
    } catch {
      /* dangling */
    }
    if (resolves) return;
    rmSync(link, { force: true });
  }
  if (live) symlinkSync(target, link);
}

function setupHome(bin: string, home: string, model: string, mcp: McpLaunch): Promise<void> {
  const key = q([bin, home, model, mcp.command, mcp.args]);
  const hit = setups.get(key);
  if (hit) return hit;
  const p = (async () => {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(join(home, "work"), { recursive: true, mode: 0o700 });
    relink(join(home, "auth.json"), join(homedir(), ".codex", "auth.json"));
    // The catalog command must not start from an earlier run's config (or its one-model catalog): remove both first.
    for (const f of ["config.toml", "catalog.json"]) rmSync(join(home, f), { force: true });
    const models = await runOnce(bin, ["debug", "models"], childEnv(process.env, { CODEX_HOME: home }), join(home, "work"), setupOwn);
    if (models.code !== 0) throw new Error("codex debug models failed");
    const catalogPath = join(home, "catalog.json");
    writeFileSync(catalogPath, q(lockedCatalog(JSON.parse(models.out), model)), { mode: 0o600 });
    writeFileSync(join(home, "config.toml"), codexConfigToml({ model, catalogPath, mcp }), { mode: 0o600 });
  })();
  setups.set(key, p);
  p.catch(() => setups.delete(key));
  return p;
}

/** Map Codex `exec --json` events. `tools` is the inventory the preflight proved for this run. */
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
        // The allowlist check runs on the first event of a call, whichever event that is.
        if (!started.has(id)) {
          started.add(id);
          if (KNOWN.has(str(it.tool))) sink.toolCall(id, it.tool as AgentToolName, it.arguments ?? {});
          else sink.toolCall(id, null, it.arguments ?? {}, logRaw(it.tool, str(it.type)));
          if (e.type === "item.started") return;
        }
        if (e.type === "item.completed") {
          const ok = it.status === "completed" && !it.error && it.result?.is_error !== true;
          const text = contentText(it.result?.content) || str(it.error?.message);
          return sink.toolResult(id, ok, text);
        }
        return;
      }
      if (it.type === "agent_message" && e.type === "item.completed" && str(it.text).trim()) return sink.text(it.text);
      return;
    }
    if (e.type === "turn.completed") return sink.done("");
    if (e.type === "turn.failed") return sink.error("turn_failed");
    if (e.type === "error") return sink.error("codex_error");
  };
}

export const codexDriver: Driver = {
  label: "Codex CLI",
  async prepare(i) {
    const bin = agentServerConfig().codexBin;
    const home = join(i.workRoot, "codex-home");
    const mcp = guarded(i.mcp);
    await setupHome(bin, home, i.model, mcp);
    if (i.stopped()) throw new Error("stopped");
    const runEnv = childEnv(process.env, { CODEX_HOME: home });
    const work = join(home, "work");
    const pi = await runOnce(bin, ["debug", "prompt-input", ...codexEnvFlags(mcp.env), "inventory"], runEnv, work, i.own);
    if (pi.code !== 0) throw new Error("codex debug prompt-input failed");
    const inventory = codexTools(JSON.parse(pi.out));
    const tools = checkCodexInventory(inventory.names, i.allowed, inventory.shown);
    const flags = ["--json", "--skip-git-repo-check", "--ignore-rules", ...codexEnvFlags(mcp.env), "-c", `developer_instructions=${q(i.system)}`];
    return {
      launch: {
        bin,
        args: i.resume ? ["exec", "resume", ...flags, i.resume, "-"] : ["exec", ...flags, "-"],
        env: runEnv,
        cwd: work,
        stdin: i.prompt,
      },
      handle: handleCodex(tools),
    };
  },
};
