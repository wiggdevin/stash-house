import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentToolName } from "@stash/schema";
import { agentServerConfig } from "../config";
import { childEnv, contentText, guarded, killGroup, logRaw, SESSION_RE, STASH_SURFACE, str, surfaceOf, type DriverInput, type DriverRun, type SurfaceDriver, type McpLaunch, type Sink, type ToolSurface } from "./types";

export const CODEX_FEATURES_OFF = [
  "apps", "browser_annotation_api", "browser_use", "browser_use_external", "browser_use_full_cdp_access", "code_mode", "code_mode_host",
  "computer_use", "goals", "hooks", "image_generation", "in_app_browser", "in_app_local_automation", "multi_agent_v2", "plugin_sharing",
  "plugins", "remote_plugin", "shell_snapshot", "shell_tool", "skill_mcp_dependency_install", "sleep_tool", "tool_suggest", "unified_exec",
  "unified_exec_tty", "view_image", "workspace_dependencies", "write_stdin_approval", "daemon_auto_start",
];
const CODEX_HARNESS_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
const ITEM_OK = new Set(["agent_message", "reasoning", "mcp_tool_call", "error"]);
const PREFLIGHT_TIMEOUT_MS = 60_000, PREFLIGHT_MAX = 8 << 20, WRAPPER_GRACE_MS = 6000, q = JSON.stringify;

function runOnce(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, own: Set<ChildProcess>, file?: string): Promise<{ code: number | null; out: string }> {
  const ran = new Promise<{ code: number | null; out: string }>((ok) => {
    const fd = file ? openSync(file, "wx", 0o600) : null, child = spawn(bin, args, { cwd, env, stdio: ["ignore", fd ?? "pipe", "ignore"], detached: true });
    if (fd !== null) closeSync(fd);
    own.add(child);
    let parts: Buffer[] = [], size = 0, stopped = false;
    // Only a wrapper writes to a file. It stops its own job on TERM, and that job would outlive a KILL for some seconds.
    const stop = () => { if (stopped) return; stopped = true; parts = []; if (file) killGroup(child, "SIGTERM", undefined, WRAPPER_GRACE_MS); else killGroup(child, "SIGKILL"); };
    child.stdout?.on("data", (d: Buffer) => { if (stopped) return; if ((size += d.length) > PREFLIGHT_MAX) stop(); else parts.push(d); });
    const t = setTimeout(stop, PREFLIGHT_TIMEOUT_MS), watch = file ? setInterval(() => { try { if (statSync(file).size > PREFLIGHT_MAX) stop(); } catch { stop(); } }, 50) : undefined;
    const end = () => { clearTimeout(t); clearInterval(watch); };
    child.on("error", () => { end(); own.delete(child); ok({ code: null, out: "" }); });
    child.on("close", (code) => { end(); killGroup(child, "SIGTERM", () => own.delete(child)); ok({ code: stopped ? null : code, out: Buffer.concat(parts).toString("utf8") }); });
  });
  return file ? ran.then(({ code }) => ({ code, out: code !== null && statSync(file).size <= PREFLIGHT_MAX ? readFileSync(file, "utf8") : "" })).finally(() => rmSync(file, { force: true })) : ran;
}
const CHECK_CATALOG = "catalog-check.json";
/** Files of one run in the Codex home, which its runs share. */
export const CODEX_RUN_FILE = /^(?:out-[\da-f-]{36}\.jsonl|rules-[\da-f-]{36}\.md)$/;
const outFile = (home: string, use?: boolean) => (use ? join(home, `out-${randomUUID()}.jsonl`) : undefined);

/** Fields of another provider's catalogue entry that do not hold for a model built from it. */
const TEMPLATE_DROP = ["model_messages", "service_tiers", "additional_speed_tiers", "default_service_tier", "upgrade", "availability_nux", "comp_hash"];

/** `use_responses_lite` moves the tools into the input, which only OpenAI reads: another provider gets them in the request's own `tools`. */
export function lockedCatalog(catalog: any, model: string, template: string | null = null) {
  const bySlug = (slug: string) => (catalog?.models ?? catalog)?.find?.((m: any) => m?.slug === slug);
  let entry = bySlug(model);
  if (!entry && template) {
    const from = bySlug(template);
    if (from) {
      entry = { ...from, slug: model, display_name: model, description: model, base_instructions: "You work through the tools you are given and finish the task you are set.", input_modalities: ["text", "image"] };
      for (const k of TEMPLATE_DROP) delete entry[k];
    }
  }
  if (!entry) throw new Error("the model is not in the codex catalog");
  const m = { ...entry, shell_type: "disabled", experimental_supported_tools: [], supports_search_tool: false };
  if (template) m.use_responses_lite = false;
  for (const k of ["tool_mode", "apply_patch_tool_type", "web_search_tool_type", "multi_agent_version"]) delete m[k];
  return { models: [m] };
}

export const codexConfigToml = (o: { model: string; catalogPath: string; mcp: McpLaunch; server?: string; effort?: string; tier?: string | null }) =>
  `model = ${q(o.model)}\nmodel_reasoning_effort = ${q(o.effort ?? STASH_SURFACE.codex.effort)}\n${o.tier === null ? "" : `service_tier = ${q(o.tier ?? STASH_SURFACE.codex.tier)}\n`}model_catalog_json = ${q(o.catalogPath)}\napproval_policy = "never"\nsandbox_mode = "read-only"\nweb_search = "disabled"\ncheck_for_update_on_startup = false\n\n[features]\n${CODEX_FEATURES_OFF.map((f) => `${f} = false`).join("\n")}\n\n[agents]\nenabled = false\n\n[tools.experimental_request_user_input]\nenabled = false\n\n[skills]\ninclude_instructions = false\n\n[mcp_servers.${o.server ?? STASH_SURFACE.server}]\ncommand = ${q(o.mcp.command)}\nargs = ${q(o.mcp.args)}\ndefault_tools_approval_mode = "approve"\n`;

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

export function checkCodexInventory<N extends string = AgentToolName>(names: string[], allowed: ReadonlySet<N>, shown?: readonly string[], surface: Pick<ToolSurface<N>, "server" | "names"> = STASH_SURFACE as unknown as ToolSurface<N>): N[] {
  const ns = `mcp__${surface.server}/`, known = new Set<string>(surface.names), stash: N[] = [], bad: string[] = [];
  let firstBad = -1;
  for (const [i, n] of names.entries()) {
    if (CODEX_HARNESS_TOOLS.some((h) => n === h || n === `functions/${h}`)) continue;
    const bare = n.startsWith(ns) ? n.slice(ns.length) : "";
    if (known.has(bare) && allowed.has(bare as N)) stash.push(bare as N);
    else { if (firstBad < 0) firstBad = i; bad.push(n); }
  }
  if (bad.length) throw Object.assign(new Error(`codex offers tools outside stash: ${bad.slice(0, 5).join(", ")}`), { detail: shown?.[firstBad] ?? bad[0] });
  if (!stash.length) throw new Error("codex did not load the stash tools");
  return stash;
}

const codexEnvFlags = (mcpEnv: Record<string, string>, server: string) => Object.entries(mcpEnv).flatMap(([k, v]) => ["-c", `mcp_servers.${server}.env.${k}=${q(v)}`]);
interface Setup { ready: Promise<string>; own: Set<ChildProcess>; waiting: number }
const setups = new Map<string, Setup>();
const exists = (fn: () => unknown) => { try { fn(); return true; } catch { return false; } };

const RULES_NOTE = "# Rules from Stash House\nThese are the current rules for this message. They win over the text above, and over any older copy of them in this chat.";

/** Prepares the Codex home once per setup; gives the model's own base instructions. */
function setupHome(bin: string, home: string, model: string, mcp: McpLaunch, surface: Pick<ToolSurface<string>, "server" | "codex">): { key: string; setup: Setup } {
  const { signIn, effort, tier, template, env, outputToFile } = surface.codex, key = q([bin, home, model, mcp.command, mcp.args, surface.server, signIn, effort, tier, template]), hit = setups.get(key);
  if (hit) return { key, setup: hit };
  const setupOwn = new Set<ChildProcess>();
  const p = (async () => {
    mkdirSync(join(home, "work"), { recursive: true, mode: 0o700 });
    const link = join(home, "auth.json"), target = join(homedir(), ".codex", "auth.json");
    if (signIn && !exists(() => statSync(link))) { if (exists(() => lstatSync(link))) rmSync(link, { force: true }); if (exists(() => statSync(target))) symlinkSync(target, link); }
    for (const f of ["config.toml", "catalog.json", CHECK_CATALOG]) rmSync(join(home, f), { force: true });
    const models = await runOnce(bin, ["debug", "models"], childEnv(process.env, { ...env?.(), CODEX_HOME: home }), join(home, "work"), setupOwn, outFile(home, outputToFile));
    if (models.code !== 0) throw new Error("codex debug models failed");
    const catalogPath = join(home, "catalog.json"), catalog = lockedCatalog(JSON.parse(models.out), model, template);
    writeFileSync(catalogPath, q(catalog), { mode: 0o600 });
    // `debug prompt-input` lists the tools only in the lite form, so the check reads a copy that differs in nothing else.
    writeFileSync(join(home, CHECK_CATALOG), q({ models: catalog.models.map((m) => ({ ...m, use_responses_lite: true })) }), { mode: 0o600 });
    writeFileSync(join(home, "config.toml"), codexConfigToml({ model, catalogPath, mcp, server: surface.server, effort, tier }), { mode: 0o600 });
    return str(catalog.models[0]?.base_instructions);
  })();
  const setup: Setup = { ready: p, own: setupOwn, waiting: 0 };
  setups.set(key, setup); p.catch(() => { if (setups.get(key) === setup) setups.delete(key); });
  return { key, setup };
}
/** Waits for the shared setup, but not past the run's own stop. The last run to leave an unfinished setup takes its processes along, to end them as its own. */
async function awaitSetup({ key, setup }: { key: string; setup: Setup }, i: Pick<DriverInput, "stopped" | "own">): Promise<string> {
  let poll: ReturnType<typeof setInterval> | undefined, over = false;
  setup.waiting++;
  try {
    const left = new Promise<null>((ok) => { poll = setInterval(() => { if (i.stopped()) ok(null); }, 100); });
    const base = await Promise.race([setup.ready.finally(() => { over = true; }), left]);
    if (base !== null) return base;
  } finally { clearInterval(poll); setup.waiting--; }
  if (!over && setup.waiting === 0) {
    if (setups.get(key) === setup) setups.delete(key);
    for (const c of setup.own) i.own.add(c);
    await setup.ready.catch(() => {});
  }
  throw new Error("stopped");
}

const WHOLE_RESULT = '{"content":[{"type":"text","text":';
/**
 * What a tool said. Codex reports a result of more than about 1 MB, such as a look at six pictures, as one text: the
 * whole result written out, with its middle cut away. The tool's own words come first in it and are read back here;
 * without them the look is recorded as "0 images", and nothing it showed counts as seen.
 */
function resultText(content: unknown): string {
  const text = contentText(content);
  if (!text.startsWith(WHOLE_RESULT)) return text;
  // No repeat inside a repeat over the same characters: a string cut before its closing quote would take for ever.
  const first = /"[^"\\]*(?:\\.[^"\\]*)*"/y;
  first.lastIndex = WHOLE_RESULT.length;
  try { return JSON.parse(first.exec(text)![0]) as string; } catch { return text; }
}

export function handleCodex<N extends string = AgentToolName>(tools: N[], surface: Pick<ToolSurface<N>, "server" | "names"> = STASH_SURFACE as unknown as ToolSurface<N>) {
  const started = new Set<string>(), known = new Set<string>(surface.names);
  return (e: any, sink: Sink<N>): void => {
    if (!e || typeof e !== "object") return;
    if (e.type === "thread.started") return sink.init(tools, SESSION_RE.test(str(e.thread_id)) ? e.thread_id : null);
    if (e.type === "item.started" || e.type === "item.updated" || e.type === "item.completed") {
      const it = e.item ?? {};
      if (!ITEM_OK.has(it.type)) return sink.violation("The agent was stopped: it reached for a tool outside Stash House.", str(it.type) || "item");
      if (it.type === "mcp_tool_call") {
        if (it.server !== surface.server) return sink.violation("The agent was stopped: it called a tool outside Stash House.", [logRaw(it.server, ""), logRaw(it.tool, "")].filter(Boolean).join(":") || str(it.type));
        const id = str(it.id).slice(0, 100);
        if (!started.has(id)) {
          started.add(id);
          if (known.has(str(it.tool))) sink.toolCall(id, it.tool as N, it.arguments ?? {});
          else sink.toolCall(id, null, it.arguments ?? {}, logRaw(it.tool, str(it.type)));
          if (e.type === "item.started") return;
        }
        if (e.type === "item.completed") sink.toolResult(id, it.status === "completed" && !it.error && it.result?.is_error !== true, resultText(it.result?.content) || str(it.error?.message));
      } else if (it.type === "agent_message" && e.type === "item.completed" && str(it.text).trim()) sink.text(it.text);
    } else if (e.type === "turn.completed") sink.done("");
    else if (e.type === "turn.failed") sink.error("turn_failed");
    else if (e.type === "error") sink.error("codex_error");
  };
}

export const codexDriver: SurfaceDriver = {
  label: "Codex CLI",
  async prepare<N extends string>(i: DriverInput<N>): Promise<DriverRun<N>> {
    const surface = surfaceOf(i), bin = surface.codex.bin ?? agentServerConfig().codexBin, home = join(i.workRoot, "codex-home"), mcp = guarded(i.mcp);
    const shared = setupHome(bin, home, i.model, mcp, surface), base = await (i.surface ? awaitSetup(shared, i) : shared.setup.ready);
    if (i.stopped()) throw new Error("stopped");
    const runEnv = () => childEnv(process.env, { ...surface.codex.env?.(), CODEX_HOME: home }), work = join(home, "work");
    const pi = await runOnce(bin, ["debug", "prompt-input", ...codexEnvFlags(mcp.env, surface.server), ...(surface.codex.template ? ["-c", `model_catalog_json=${q(join(home, CHECK_CATALOG))}`] : []), "inventory"], runEnv(), work, i.own, outFile(home, surface.codex.outputToFile));
    if (pi.code !== 0) throw new Error("codex debug prompt-input failed");
    const inventory = codexTools(JSON.parse(pi.out)), tools = checkCodexInventory(inventory.names, i.allowed, inventory.shown, surface);
    // The rules change per message. developer_instructions are stored in the thread: a resume keeps the first ones, and
    // they outrank a correction in the user's turn. The instructions file replaces the base text and is read on every run.
    const rules = join(home, `rules-${randomUUID()}.md`), stdoutFile = outFile(home, surface.codex.outputToFile);
    writeFileSync(rules, [base, RULES_NOTE, i.system].filter(Boolean).join("\n\n"), { mode: 0o600, flag: "wx" });
    const flags = ["--json", "--skip-git-repo-check", "--ignore-rules", ...(surface.ephemeral ? ["--ephemeral"] : []), ...codexEnvFlags(mcp.env, surface.server), "-c", `model_instructions_file=${q(rules)}`];
    return {
      launch: { bin, args: i.resume ? ["exec", "resume", ...flags, i.resume, "-"] : ["exec", ...flags, "-"], env: runEnv(), cwd: work, stdin: i.prompt, ...(stdoutFile ? { stdoutFile } : {}), ...(surface.codex.env ? { freshEnv: runEnv } : {}) },
      handle: handleCodex(tools, surface),
      dispose() { for (const f of [rules, stdoutFile]) if (f) try { rmSync(f, { force: true }); } catch {} },
    };
  },
};
