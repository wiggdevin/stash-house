import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentToolName } from "@stash/schema";
import { agentServerConfig } from "../config";
import { guarded, logRaw, SESSION_RE, STASH_SURFACE, str, surfaceOf, type DriverInput, type DriverRun, type SurfaceDriver, type Sink, type ToolSurface } from "./types";

const prefixOf = (server: string) => `mcp_${server}_`;
const ENV_KEYS = ["PATH", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG"];
const PLAN_ITEM_KEYS = new Set(["id", "title", "status"]), q = JSON.stringify;

export const shellWord = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
export const agyBrain = (home: string) => join(home, ".gemini", "antigravity-cli", "brain");

/**
 * Removes the offloaded copies of the images this run was returned (their sha256 is in its receipts file) from the
 * conversation's brain folders. Only regular, single-linked files whose real path stays inside the brain and matches
 * the offload layout are removed; nothing else, and never a folder (the conversation home is shared by its runs).
 */
export function removeOffloadedCopies(brains: readonly string[], receipts: string): number {
  let hashes: Set<string>;
  try { hashes = new Set(readFileSync(receipts, "utf8").split("\n").filter((h) => /^[0-9a-f]{64}$/.test(h))); } catch { return 0; }
  if (!hashes.size) return 0;
  let removed = 0;
  for (const brain of new Set(brains)) {
    let root: string;
    try { root = realpathSync(brain); } catch { continue; }
    const list = (d: string) => { try { return readdirSync(d, { withFileTypes: true }); } catch { return []; } };
    for (const conv of list(root)) {
      if (!conv.isDirectory()) continue;
      const steps = join(root, conv.name, ".system_generated", "steps");
      for (const step of list(steps)) {
        if (!step.isDirectory()) continue;
        for (const f of list(join(steps, step.name))) {
          const file = join(steps, step.name, f.name), rel = relative(root, file);
          if (!f.isFile() || !MEDIA_RE.test(rel)) continue;
          try {
            const st = lstatSync(file);
            if (!st.isFile() || st.nlink !== 1 || st.size > 1_500_000 || realpathSync(file) !== join(root, rel)) continue;
            if (!hashes.has(createHash("sha256").update(readFileSync(file)).digest("hex"))) continue;
            unlinkSync(file); removed++;
          } catch { /* gone or unreadable: leave it */ }
        }
      }
    }
  }
  return removed;
}
export const MEDIA_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/\.system_generated\/steps\/\d{1,6}\/media_\d{1,3}\.(?:jpe?g|png|webp)$/;
export const AGY_MAX_IMAGE_READS = 60, AGY_MAX_PLAN_STEPS = 30;
export const agySightRule = (tools: readonly string[]) =>
  `Images from ${tools.join(" and ")} arrive as files named in a '[Resource offloaded to file://...]' line. Use read_file only for the exact paths returned THIS TURN. Open each current result. For an earlier image call the view tool again. Other files are refused and stop the run.`;
export const AGY_SIGHT_RULE = agySightRule([...STASH_SURFACE.sight]);

export function planRefusal(params: unknown): string | null {
  const kind = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
  if (kind(params) !== "object") return `params=${kind(params)}`;
  const keys = Object.keys(params as object);
  if (keys.length !== 1 || keys[0] !== "steps") return `keys=${keys.join(".") || "none"}`;
  const steps = (params as { steps: unknown }).steps;
  if (!Array.isArray(steps)) return `steps=${kind(steps)}`;
  if (steps.length > 50) return "steps>50";
  for (const [i, item] of steps.entries()) {
    if (kind(item) !== "object") return `item${i}=${kind(item)}`;
    for (const [k, v] of Object.entries(item as object)) {
      if (!PLAN_ITEM_KEYS.has(k)) return `item${i}.${k}=key`;
      if (typeof v !== "string") return `item${i}.${k}=${kind(v)}`;
      if (v.length > 500) return `item${i}.${k}>500`;
    }
  }
  return null;
}

export function isOffloadedImage(path: unknown, brains: readonly string[]): boolean {
  if (typeof path !== "string" || !path || path.includes("\0") || path.length > 4096) return false;
  let p = path;
  if (p.startsWith("file://")) try { p = fileURLToPath(p); } catch { return false; }
  return isAbsolute(p) && normalize(p) === p && brains.some((b) => { const rel = relative(b, p); return !rel.startsWith("..") && !isAbsolute(rel) && MEDIA_RE.test(rel); });
}

export const agySettings = (homes: readonly string[], works: readonly string[]) => ({
  permissions: {
    allow: [...new Set(homes)].map((h) => `read_file(${agyBrain(h)}/*/.system_generated/steps/**)`),
    deny: [...[...new Set(works)].flatMap((w) => [`read_file(${w}/**)`, `read_file(${w})`]), "edit_file(*)", "write_file(*)"],
  },
});

export const agyConfig = (tools: readonly string[], sight = false, server = STASH_SURFACE.server) => ({
  userSettings: {
    permissionPreset: "AGENT_PERMISSION_PRESET_REQUEST_REVIEW", autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_OFF",
    nonWorkspaceFileAccessPolicy: "AGENT_SETTING_POLICY_DENY", enableTerminalSandbox: true,
    globalPermissionGrants: {
      allow: tools.map((t) => `mcp(${server}/${t})`),
      deny: ["command(*)", "write_file(*)", ...(sight ? [] : ["read_file(*)"]), "read_url(*)", "write_file(/)", ...(sight ? [] : ["read_file(/)"]), "download_url(*)", "execute_url(*)"],
    },
  },
});

export const agyHookScript = (tools: readonly string[], brain?: string, receipts?: string, surface: Pick<ToolSurface<string>, "server" | "hookChars"> = STASH_SURFACE): string => `import { lstatSync, readFileSync, realpathSync } from "node:fs"; import { createHash } from "node:crypto"; import { isAbsolute } from "node:path"; import { fileURLToPath } from "node:url";
const ok = new Set(${q(tools.map((t) => `${prefixOf(surface.server)}${t}`))}), brain = ${brain ? q(brain) : "null"}, receipts = ${receipts ? q(receipts) : "null"}, media = ${MEDIA_RE};
function image(args) {
  if (!brain || !receipts) return false;
  try {
    let p = args?.Path; if (typeof p !== "string" || !p || p.includes("\\0")) return false;
    if (p.startsWith("file://")) p = fileURLToPath(p); if (!isAbsolute(p)) return false;
    const root = realpathSync(brain), prefix = p.startsWith(brain + "/") ? brain : root, rel = p.slice(prefix.length + 1);
    if (!p.startsWith(prefix + "/") || !media.test(rel) || realpathSync(p) !== root + "/" + rel) return false;
    const stat = lstatSync(p); if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > 1500000) return false;
    return readFileSync(receipts, "utf8").split("\\n").includes(createHash("sha256").update(readFileSync(p)).digest("hex"));
  } catch { return false; }
}
let s = ""; process.stdin.setEncoding("utf8").on("data", (d) => { if (s.length < ${surface.hookChars}) s += d; }).on("end", () => {
  let allow = false; try { const call = JSON.parse(s)?.toolCall ?? {}, name = String(call.name ?? ""); allow = ok.has(name) || (name === "read_file" && image(call.args)); } catch {}
  process.stdout.write(JSON.stringify(allow ? { decision: "allow" } : { decision: "deny", reason: "Only the stash tools are available." }) + "\\n");
});\n`;

function writeHome<N extends string>(i: DriverInput<N>, home: string, tools: N[], sight: boolean, surface: ToolSurface<N>) {
  const gem = join(home, ".gemini"), conf = join(gem, "config"), cli = join(gem, "antigravity-cli"), work = join(home, "work");
  for (const d of [home, gem, conf, cli, work, join(home, "Library")]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const keychains = join(home, "Library", "Keychains");
  if (!existsSync(keychains)) symlinkSync(join(homedir(), "Library", "Keychains"), keychains);
  const mcp = guarded(i.mcp), receipts = sight ? join(conf, `views-${randomUUID()}.sha256`) : undefined;
  if (receipts) writeFileSync(receipts, "", { mode: 0o600, flag: "wx" });
  const hook = join(conf, "stash-hook.mjs"), w = (p: string, body: string) => writeFileSync(p, body, { mode: 0o600 });
  w(join(conf, "config.json"), q(agyConfig(tools, sight, surface.server), null, 2));
  w(hook, agyHookScript(tools, sight ? agyBrain(home) : undefined, receipts, surface));
  w(join(conf, "hooks.json"), q({ "stash-only": { PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: `${shellWord(process.execPath)} ${shellWord(hook)}`, timeout: 10 }] }] } }, null, 2));
  w(join(conf, "mcp_config.json"), q({ mcpServers: { [surface.server]: { command: mcp.command, args: mcp.args, env: receipts ? { ...mcp.env, STASH_AGY_VIEWS: receipts } : mcp.env, tools: Object.fromEntries(tools.map((t) => [t, { eager: true }])) } } }, null, 2));
  w(join(cli, "settings.json"), q({ trustedWorkspaces: [work] }, null, 2));
  w(join(gem, "GEMINI.md"), sight ? `${i.system}\n\n${agySightRule(tools.filter((t) => surface.sight.has(t)))}\n` : `${i.system}\n`);
  return { work, receipts };
}

export function handleAgy<N extends string = AgentToolName>(model: string, configured: readonly N[], brains: readonly string[] = [], receipts?: string, surface: Pick<ToolSurface<N>, "server" | "names" | "imageReads"> = STASH_SURFACE as unknown as ToolSurface<N>) {
  const PREFIX = prefixOf(surface.server), KNOWN = new Set<string>(surface.names);
  const texts = new Map<number, string>(), started = new Set<number>(), imageReads = new Set<number>(), planSteps = new Set<number>(), opened = new Set<string>();
  const expected = () => (receipts ? readFileSync(receipts, "utf8").split("\n").filter(Boolean) : []);
  return (e: any, sink: Sink<N>): void => {
    if (!e || typeof e !== "object") return;
    if (e.event === "init") {
      const init = e.init ?? {};
      if (init.model !== model) return sink.violation("The agent was stopped: it did not start the chosen model.");
      const sent: unknown[] = Array.isArray(init.tools) ? init.tools : [], all: string[] = sent.map(String), id = str(e.conversation_id);
      const names = all.filter((t) => t.startsWith("mcp_")).map((t) => (t.startsWith(PREFIX) && KNOWN.has(t.slice(PREFIX.length)) ? t.slice(PREFIX.length) : t));
      return names.length ? sink.init(names, SESSION_RE.test(id) ? id : null, sent.filter((_, k) => all[k]!.startsWith("mcp_"))) : sink.init([...configured], SESSION_RE.test(id) ? id : null);
    }
    if (e.event === "step_update") {
      const s = e.step_update ?? {}, idx = Number(s.step_index), toolName = str(s.tool_name) || str(s.tool_info?.name) || str(s.tool_call?.name) || str(s.toolCall?.name);
      if (s.step_type === "tool" || !!toolName || (s.tool_info && typeof s.tool_info === "object") || !!s.tool_call || !!s.toolCall) {
        const sentName = [s.tool_name, s.tool_info?.name, s.tool_call?.name, s.toolCall?.name].find((v) => v !== undefined && v !== null && v !== "");
        const detail = toolName || logRaw(sentName, str(s.step_type) || "step"), params = s.tool_info?.parameters;
        if (!Number.isInteger(idx) || idx < 0) return sink.violation("The agent was stopped: it reported a tool step it could not account for.", detail);
        if (toolName === "read_file" && brains.length) {
          if (!isOffloadedImage(params?.Path, brains)) return sink.violation("The agent was stopped: it tried to open a file that is not a viewed image.", toolName);
          if (s.state === "ERROR" || s.tool_info?.error) return sink.violation("The agent could not open a returned image. Try viewing it again.", toolName);
          if (receipts) {
            try {
              const path: string = params.Path, file = path.startsWith("file://") ? fileURLToPath(path) : path, stat = lstatSync(file);
              if (!isOffloadedImage(realpathSync(file), brains) || !stat.isFile() || stat.nlink !== 1 || stat.size > 1_500_000) throw new Error("invalid file");
              const hash = createHash("sha256").update(readFileSync(file)).digest("hex");
              if (!expected().includes(hash)) throw new Error("unexpected image");
              if (s.state === "DONE") { opened.add(hash); sink.imageOpened?.(hash); }
            } catch { return sink.violation("The agent was stopped because the image could not be verified for this run.", toolName); }
          }
          if (imageReads.add(idx).size > (surface.imageReads ?? AGY_MAX_IMAGE_READS)) sink.violation("The agent was stopped: it opened more images than a run allows.", toolName);
          return;
        }
        if (toolName === "update_steps" && (params === undefined || params === null || planRefusal(params) === null)) {
          if (planSteps.has(idx)) return;
          if (planSteps.add(idx).size > AGY_MAX_PLAN_STEPS) return sink.violation(`The agent was stopped: it updated its plan more than ${AGY_MAX_PLAN_STEPS} times in one run.`, toolName);
          return console.warn(`[agent] plan step ignored n=${planSteps.size}`);
        }
        if (!toolName.startsWith(PREFIX)) return sink.violation("The agent was stopped: it reached for a tool outside Stash House.", toolName === "update_steps" ? `update_steps:${planRefusal(params)}` : detail);
        const bare = toolName.slice(PREFIX.length), callId = `step_${idx}`;
        if (!started.has(idx)) { started.add(idx); sink.toolCall(callId, KNOWN.has(bare) ? (bare as N) : null, params ?? {}, toolName); }
        if (s.state === "DONE" || s.state === "ERROR") { const err = s.tool_info?.error, ok = s.state === "DONE" && !err; sink.toolResult(callId, ok, ok ? str(s.tool_info?.output) : str(err?.message)); }
      } else if (s.step_type === "agent_response") {
        const d = str(s.text_delta);
        if (d) { texts.set(idx, (texts.get(idx) ?? "") + d); sink.delta(d); }
        if (s.state === "DONE") { const t = texts.get(idx) ?? ""; texts.delete(idx); if (t.trim()) sink.text(t); }
      }
    } else if (e.event === "result") {
      const r = e.result ?? {}, id = str(r.conversation_id);
      if (SESSION_RE.test(id)) sink.session(id);
      if (r.status !== "SUCCESS") return sink.error(/^[A-Z_]{1,24}$/.test(str(r.status)) ? r.status : "result");
      try { if (expected().some((hash) => !opened.has(hash))) return sink.violation("Gemini left one or more returned images unopened. Try a smaller selection.", "unopened image"); }
      catch { return sink.violation("Gemini image delivery could not be verified.", "image verification"); }
      sink.done(str(r.response));
    }
  };
}

export const agyDriver: SurfaceDriver = {
  label: "Antigravity CLI",
  async prepare<N extends string>(i: DriverInput<N>): Promise<DriverRun<N>> {
    const cfg = agentServerConfig(), home = join(i.workRoot, "agy", i.conversationId), surface = surfaceOf(i), tools = [...i.allowed], sight = tools.some((t) => surface.sight.has(t));
    const { work, receipts } = writeHome(i, home, tools, sight, surface);
    const realHome = realpathSync(home), homes = [...new Set([home, realHome])], works = [...new Set([work, join(realHome, "work")])];
    const runEnv: Record<string, string> = { HOME: home };
    for (const k of ENV_KEYS) if (process.env[k]) runEnv[k] = process.env[k]!;
    return {
      launch: {
        bin: cfg.agyBin, env: runEnv as unknown as NodeJS.ProcessEnv, cwd: work,
        args: ["--input-format", "stream-json", "--output-format", "stream-json", "--model", i.model, "--disable-slash-commands", "--sandbox", "--print-timeout", `${Math.max(30, Math.round((surface.timeoutMs ?? cfg.runTimeoutMs) / 1000))}s`, ...(sight ? ["--mode", "accept-edits", "--settings", q(agySettings(homes, works))] : []), ...(i.resume ? ["--conversation", i.resume] : [])],
        stdin: `${q({ event: "user", message: { role: "user", content: i.prompt } })}\n`,
      },
      handle: handleAgy(i.model, tools, sight ? homes.map(agyBrain) : [], receipts, surface),
      // The run's own offloaded image copies go first (their hashes are in the receipts file), then the receipts.
      dispose() { if (receipts) { try { removeOffloadedCopies(homes.map(agyBrain), receipts); } catch {} try { rmSync(receipts, { force: true }); } catch {} } },
    };
  },
};
