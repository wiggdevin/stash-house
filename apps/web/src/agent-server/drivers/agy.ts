/**
 * Gemini 4 Neon through the Antigravity CLI (`agy`) on the user's Ultra subscription. The :11458 proxy answers "tool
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
 *
 * Sight (2026-12-12, probed with real agy runs): agy writes an MCP image result to
 *   <home>/.gemini/antigravity-cli/brain/<conv>/.system_generated/steps/<n>/media_<k>.jpg
 * and the model sees it only through read_file. When the scope has view_items or view_frame, one read_file path is
 * opened, with these safeguards:
 *   1. agy: `--mode accept-edits` plus `--settings` allowing read_file only under that steps/ glob and denying
 *      work/, edit_file and write_file. In that mode an unmatched read asks, and a headless run cannot answer, so it
 *      is refused (proved: secret files, /etc/hosts, work/, `..` traversal all refused). The global read_file(*) deny
 *      is dropped for sight runs only, because deny beats every allow (proved).
 *   2. the hook: read_file is allowed only when the real path is inside the brain dir, matches MEDIA_RE and hashes to an image returned in this run.
 *   3. this driver: a read_file step whose path matches is an internal step (no tool event, capped); any other
 *      read_file stops the run.
 *
 * Plan checklist (2026-12-15, seen in a real Neon run): agy's own update_steps tool keeps the model's step list. It
 * has no effect outside the agent, so this driver treats a well-formed one as an internal step (no tool event, not
 * counted, capped at AGY_MAX_PLAN_STEPS). The hook still denies it, so the model gets "Only the stash tools are
 * available." and carries on. Odd parameters stop the run as any other non-stash tool does.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_MCP_NAME, AGENT_TOOL_NAMES, type AgentToolName } from "@stash/schema";
import { agentServerConfig } from "../config";
import { guarded, logRaw, SESSION_RE, str, type Driver, type DriverInput, type Sink } from "./types";

const PREFIX = `mcp_${AGENT_MCP_NAME}_`;
const KNOWN = new Set<string>(AGENT_TOOL_NAMES);
const ENV_KEYS = ["PATH", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG"];
const q = JSON.stringify;
/** One POSIX shell word: single quotes, with each embedded quote closed, escaped and reopened. */
export const shellWord = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

/** Tools whose results carry images. A scope with one of them gets the pinned read_file path (header, "Sight"). */
const SIGHT_TOOLS = new Set<string>(["view_items", "view_frame"]);
export const agySight = (tools: readonly AgentToolName[]) => tools.some((t) => SIGHT_TOOLS.has(t));
/** The brain dir under an agy HOME; image results are offloaded below it. */
export const agyBrain = (home: string) => join(home, ".gemini", "antigravity-cli", "brain");
/** An offloaded image, relative to the brain dir: <conversation uuid>/.system_generated/steps/<n>/media_<k>.<ext>. */
export const MEDIA_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/\.system_generated\/steps\/\d{1,6}\/media_\d{1,3}\.(?:jpe?g|png|webp)$/;
/** Internal image reads allowed per run (view_items sends at most 6 images per call, 8 calls). */
export const AGY_MAX_IMAGE_READS = 60;
/**
 * update_steps steps allowed per run. A run makes at most 60 stash tool calls (AGENT_MAX_TOOL_CALLS) and a model
 * updates its plan about once per stage, so half that leaves room for a plan update every other call while a planning
 * loop still stops long before the run's time limit.
 */
export const AGY_MAX_PLAN_STEPS = 30;
const PLAN_ITEM_KEYS = new Set(["id", "title", "status"]);
/**
 * Why update_steps parameters are not a plain plan checklist, or null when they are: exactly {steps} of at most 50
 * objects whose only fields are id, title and status, each a string of at most 500 characters. The reason goes to the
 * server log: key names, types and limits only, never values.
 */
export function planRefusal(params: unknown): string | null {
  const kind = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
  if (kind(params) !== "object") return `params=${kind(params)}`;
  const keys = Object.keys(params as object);
  if (keys.length !== 1 || keys[0] !== "steps") return `keys=${keys.join(".") || "none"}`;
  const steps = (params as { steps: unknown }).steps;
  if (!Array.isArray(steps)) return `steps=${kind(steps)}`;
  if (steps.length > 50) return `steps>50`;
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
/** update_steps parameters that are safe to ignore: absent, or a plain plan checklist (planRefusal). */
export const isPlanChecklist = (params: unknown): boolean => params === undefined || params === null || planRefusal(params) === null;

/** The rule the model gets when it can see: where the images are and that nothing else opens. */
export const AGY_SIGHT_RULE =
  "Images from view_items and view_frame arrive as files named in a '[Resource offloaded to file://...]' line. Use read_file only for the exact paths returned THIS TURN. Open each current result. For an earlier image call the view tool again. Other files are refused and stop the run.";

/** Is `path` (a plain path or file:// URL) an offloaded image under one of `brains`? Lexical check, no disk access. */
export function isOffloadedImage(path: unknown, brains: readonly string[]): boolean {
  if (typeof path !== "string" || !path || path.includes("\0") || path.length > 4096) return false;
  let p = path;
  if (p.startsWith("file://")) {
    try {
      p = fileURLToPath(p);
    } catch {
      return false;
    }
  }
  if (!isAbsolute(p)) return false;
  if (normalize(p) !== p) return false;
  return brains.some((b) => {
    const rel = relative(b, p);
    return !rel.startsWith("..") && !isAbsolute(rel) && MEDIA_RE.test(rel);
  });
}

/** The --settings object for a sight run: the one read glob, and denies for work/, edits and writes. */
export function agySettings(homes: readonly string[], works: readonly string[]) {
  return {
    permissions: {
      allow: [...new Set(homes)].map((h) => `read_file(${agyBrain(h)}/*/.system_generated/steps/**)`),
      deny: [...[...new Set(works)].flatMap((w) => [`read_file(${w}/**)`, `read_file(${w})`]), "edit_file(*)", "write_file(*)"],
    },
  };
}

/** Permission grants: the stash tools of this scope, nothing else. A sight run drops the read_file denies (header). */
export function agyConfig(tools: readonly AgentToolName[], sight = false) {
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
          ...(sight ? [] : ["read_file(*)"]),
          "read_url(*)",
          "write_file(/)",
          ...(sight ? [] : ["read_file(/)"]),
          "download_url(*)",
          "execute_url(*)",
        ],
      },
    },
  };
}

/**
 * The PreToolUse hook: a node script that allows only the listed agy tool names. With `brain` (a sight run) it also
 * allows read_file when the real path of the file is inside the real brain dir and matches MEDIA_RE.
 */
export function agyHookScript(tools: readonly AgentToolName[], brain?: string, receipts?: string): string {
  const names = q(tools.map((t) => `${PREFIX}${t}`));
  return [
    `import { lstatSync, readFileSync, realpathSync } from "node:fs";`,
    `import { createHash } from "node:crypto";`,
    `const receipts = ${receipts ? q(receipts) : "null"};`,
    `import { isAbsolute } from "node:path";`,
    `import { fileURLToPath } from "node:url";`,
    `const ok = new Set(${names});`,
    `const brain = ${brain ? q(brain) : "null"};`,
    `const media = ${MEDIA_RE.toString()};`,
    `function image(args) {`,
    `  if (!brain || !receipts) return false;`,
    `  try {`,
    `    let p = args?.Path;`,
    `    if (typeof p !== "string" || !p || p.includes("\\0")) return false;`,
    `    if (p.startsWith("file://")) p = fileURLToPath(p);`,
    `    if (!isAbsolute(p)) return false;`,
    `    const root = realpathSync(brain);`,
    `    const prefix = p.startsWith(brain + "/") ? brain : root;`,
    `    const rel = p.slice(prefix.length + 1);`,
    `    if (!p.startsWith(prefix + "/") || !media.test(rel) || realpathSync(p) !== root + "/" + rel) return false;`,
    `    const stat = lstatSync(p);`,
    `    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > 1500000) return false;`,
    `    const hash = createHash("sha256").update(readFileSync(p)).digest("hex");`,
    `    return readFileSync(receipts, "utf8").split("\\n").includes(hash);`,
    `  } catch { return false; }`,
    `}`,
    `let s = "";`,
    `process.stdin.setEncoding("utf8").on("data", (d) => { if (s.length < 1e6) s += d; }).on("end", () => {`,
    `  let allow = false;`,
    `  try {`,
    `    const call = JSON.parse(s)?.toolCall ?? {};`,
    `    const name = String(call.name ?? "");`,
    `    allow = ok.has(name) || (name === "read_file" && image(call.args));`,
    `  } catch {}`,
    `  process.stdout.write(JSON.stringify(allow ? { decision: "allow" } : { decision: "deny", reason: "Only the stash tools are available." }) + "\\n");`,
    `});`,
    "",
  ].join("\n");
}

function writeHome(i: DriverInput, home: string) {
  const gem = join(home, ".gemini");
  const conf = join(gem, "config");
  const cli = join(gem, "antigravity-cli");
  const work = join(home, "work");
  for (const d of [home, gem, conf, cli, work, join(home, "Library")]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const keychains = join(home, "Library", "Keychains");
  if (!existsSync(keychains)) symlinkSync(join(homedir(), "Library", "Keychains"), keychains);
  const tools = [...i.allowed];
  const sight = agySight(tools);
  const mcp = guarded(i.mcp);
  const receipts = sight ? join(conf, `views-${randomUUID()}.sha256`) : undefined;
  if (receipts) writeFileSync(receipts, "", { mode: 0o600, flag: "wx" });
  const hook = join(conf, "stash-hook.mjs");
  const w = (p: string, body: string) => writeFileSync(p, body, { mode: 0o600 });
  w(join(conf, "config.json"), q(agyConfig(tools, sight), null, 2));
  w(hook, agyHookScript(tools, sight ? agyBrain(home) : undefined, receipts));
  w(
    join(conf, "hooks.json"),
    q({ "stash-only": { PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: `${shellWord(process.execPath)} ${shellWord(hook)}`, timeout: 10 }] }] } }, null, 2),
  );
  w(
    join(conf, "mcp_config.json"),
    q({ mcpServers: { [AGENT_MCP_NAME]: { command: mcp.command, args: mcp.args, env: receipts ? { ...mcp.env, STASH_AGY_VIEWS: receipts } : mcp.env, tools: Object.fromEntries(tools.map((t) => [t, { eager: true }])) } } }, null, 2),
  );
  w(join(cli, "settings.json"), q({ trustedWorkspaces: [work] }, null, 2));
  w(join(gem, "GEMINI.md"), sight ? `${i.system}\n\n${AGY_SIGHT_RULE}\n` : `${i.system}\n`);
  return { work, receipts };
}

/** Map agy stream-json events. Text arrives as deltas per step; a finished response step becomes one text event. */
export function handleAgy(model: string, configured: readonly AgentToolName[], brains: readonly string[] = [], receipts?: string) {
  const texts = new Map<number, string>();
  const started = new Set<number>();
  const imageReads = new Set<number>();
  const planSteps = new Set<number>();
  const opened = new Set<string>();
  const expected = () => receipts ? readFileSync(receipts, "utf8").split("\n").filter(Boolean) : [];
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
        // A sight run opens offloaded view_items/view_frame images with read_file: an internal step, not a tool call.
        if (toolName === "read_file" && brains.length) {
          if (!isOffloadedImage(s.tool_info?.parameters?.Path, brains)) return sink.violation("The agent was stopped: it tried to open a file that is not a viewed image.", toolName);
          if (s.state === "ERROR" || s.tool_info?.error)
            return sink.violation("The agent could not open a returned image. Try viewing it again.", toolName);
          if (receipts) {
            try {
              const path: string = s.tool_info.parameters.Path;
              const file = path.startsWith("file://") ? fileURLToPath(path) : path;
              const real = realpathSync(file);
              const stat = lstatSync(file);
              if (!isOffloadedImage(real, brains) || !stat.isFile() || stat.nlink !== 1 || stat.size > 1_500_000)
                throw new Error("invalid file");
              const hash = createHash("sha256").update(readFileSync(file)).digest("hex");
              if (!expected().includes(hash)) throw new Error("unexpected image");
              if (s.state === "DONE") opened.add(hash);
            } catch {
              return sink.violation("The agent was stopped because the image could not be verified for this run.", toolName);
            }
          }
          imageReads.add(idx);
          if (imageReads.size > AGY_MAX_IMAGE_READS) return sink.violation("The agent was stopped: it opened more images than a run allows.", toolName);
          return;
        }
        // agy's plan checklist: an internal step (header, "Plan checklist"); odd parameters fall through to the stop below.
        if (toolName === "update_steps" && isPlanChecklist(s.tool_info?.parameters)) {
          if (planSteps.has(idx)) return;
          planSteps.add(idx);
          if (planSteps.size > AGY_MAX_PLAN_STEPS)
            return sink.violation(`The agent was stopped: it updated its plan more than ${AGY_MAX_PLAN_STEPS} times in one run.`, toolName);
          console.warn(`[agent] plan step ignored n=${planSteps.size}`); // a count only: plan text never reaches the log
          return;
        }
        if (!toolName.startsWith(PREFIX))
          return sink.violation("The agent was stopped: it reached for a tool outside Stash House.", toolName === "update_steps" ? `update_steps:${planRefusal(s.tool_info?.parameters)}` : detail);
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
      try {
        if (expected().some((hash) => !opened.has(hash)))
          return sink.violation("Gemini left one or more returned images unopened. Try a smaller selection.", "unopened image");
      } catch {
        return sink.violation("Gemini image delivery could not be verified.", "image verification");
      }
      return sink.done(str(r.response));
    }
  };
}

export const agyDriver: Driver = {
  label: "Antigravity CLI",
  async prepare(i) {
    const cfg = agentServerConfig();
    const home = join(i.workRoot, "agy", i.conversationId);
    const { work, receipts } = writeHome(i, home);
    const sight = agySight([...i.allowed]);
    // agy may report the HOME path or its real path (a symlinked TMPDIR), so both forms are pinned.
    const realHome = realpathSync(home);
    const homes = [...new Set([home, realHome])];
    const works = [...new Set([work, join(realHome, "work")])];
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
          ...(sight ? ["--mode", "accept-edits", "--settings", q(agySettings(homes, works))] : []),
          ...(i.resume ? ["--conversation", i.resume] : []),
        ],
        env: runEnv as unknown as NodeJS.ProcessEnv,
        cwd: work,
        stdin: `${q({ event: "user", message: { role: "user", content: i.prompt } })}\n`,
      },
      handle: handleAgy(i.model, [...i.allowed], sight ? homes.map(agyBrain) : [], receipts),
      dispose() {
        if (receipts) try { rmSync(receipts, { force: true }); } catch { /* A new run always gets a new receipt file. */ }
      },
    };
  },
};
