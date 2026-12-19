/**
 * One chat model CLI behind the runner (owner: Agent-A). A driver turns a run into a launch (argv, settings, cwd,
 * stdin) and maps that CLI's JSON lines to Sink calls. The runner owns everything that must be the same for every
 * provider: the tool allowlist check, fail-closed ordering, limits, timeouts, kill, storage.
 */
import type { ChildProcess } from "node:child_process";
import type { AgentModel, AgentToolName } from "@stash/schema";

/** Normalised events. Tool names are bare stash names (`search_library`), or null for anything else (a violation). */
export interface Sink {
  /** The tools the model has, proven by the CLI itself (init event) or by a preflight (Codex inventory). */
  /** `raw`: the CLI's own entries, index-aligned with `tools`, for the server log only (never events or storage). */
  init(tools: string[], sessionId: string | null, raw?: readonly unknown[]): void;
  session(id: string): void;
  delta(text: string): void;
  text(text: string): void;
  /** `raw`: the name as the CLI sent it, for the server log only (never events or storage). */
  toolCall(callId: string, name: AgentToolName | null, input: unknown, raw?: string): void;
  toolResult(callId: string, ok: boolean, text: string): void;
  /** `onlyFiller`: the CLI's own filler was the only answer it gave, and was dropped (Claude, fixback D item 2). */
  done(answer: string, onlyFiller?: boolean): void;
  error(logCode: string): void;
  /** `detail`: what was called (tool, block or item type, or server), for the server log only (never events or storage). */
  violation(message: string, detail?: string): void;
}

export interface Launch {
  bin: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdin: string;
}

export interface DriverRun {
  launch: Launch;
  handle(e: any, sink: Sink): void;
  dispose?(): void;
}

export interface McpLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface DriverInput {
  model: AgentModel | "grok-4.7"; // Grok is companion-only; the server registry is unchanged.
  /** Session of this provider to resume (a UUID), or null for a fresh one. */
  resume: string | null;
  /** Fixed rules: a system prompt (Claude), developer instructions (Codex) or GEMINI.md (agy). Never in the user turn. */
  system: string;
  /** The user turn: untrusted context block, then the user's message. */
  prompt: string;
  /** The stash MCP server, as the Claude path starts it. */
  mcp: McpLaunch;
  /** Stable folder beside the store (outside the data home) for CLI homes and cwd. */
  workRoot: string;
  conversationId: string;
  /** Stash tools for this scope. */
  allowed: ReadonlySet<AgentToolName>;
  /** Preflight children (killed with the run). */
  own: Set<ChildProcess>;
  stopped(): boolean;
}

export interface Driver {
  /** "Claude CLI", "Codex CLI", "Antigravity CLI": for messages only. */
  label: string;
  /**
   * The user turn of one corrective attempt on the same session, after a turn whose tool calls all used short names
   * and none was accepted (fix batch 2). A driver without one gets no second attempt.
   */
  corrective?: string;
  prepare(input: DriverInput): Promise<DriverRun>;
}

export const SESSION_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const str = (v: unknown) => (typeof v === "string" ? v : "");
/** A name for the server log only: the string as sent, `fallback` when absent or empty, `malformed` when not a string. */
export const logRaw = (v: unknown, fallback: string): string => (typeof v === "string" ? v || fallback : v === undefined || v === null ? fallback : "malformed");

/** The process settings a CLI child gets: only these keys (plus LC_*). */
export const CHILD_ENV_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "TMPDIR", "SHELL", "TERM", "CLAUDE_CONFIG_DIR"];

export function childEnv(source: NodeJS.ProcessEnv = process.env, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) if (v !== undefined && (CHILD_ENV_KEYS.includes(k) || /^LC_[A-Z_]+$/.test(k))) out[k] = v;
  return { ...out, ...extra } as NodeJS.ProcessEnv;
}

/**
 * Codex and agy start MCP servers in a process group of their own, so killing the agent's group would leave the
 * stash server running. This guard (morphic-studio-clone copilot.ts) runs it in its own group and ends that group
 * when the agent closes the pipe, the guard is signalled, or the server exits. With STASH_AGENT_PIDFILE set (a design
 * loop seat, Spec 2B) it appends the server's process group id there, so the loop can wait for that group even when the
 * guard itself was killed with the agent's group.
 */
const GUARD =
  `const c=require("child_process").spawn(process.execPath,process.argv.slice(1),{stdio:["pipe","inherit","inherit"],detached:true});` +
  `const pf=process.env.STASH_AGENT_PIDFILE;if(pf&&c.pid)try{require("fs").appendFileSync(pf,c.pid+"\\n")}catch{}` +
  `const k=(s)=>{try{process.kill(-c.pid,s)}catch{}};` +
  `const end=()=>{k("SIGTERM");setTimeout(()=>k("SIGKILL"),2000).unref()};process.stdin.pipe(c.stdin);` +
  `process.stdin.on("end",end);process.stdin.on("error",end);for(const s of["SIGTERM","SIGINT","SIGHUP"])process.on(s,end);` +
  `c.on("exit",(code)=>{k("SIGKILL");process.exit(code??0)});`;

export const guarded = (mcp: McpLaunch): McpLaunch => ({ command: process.execPath, args: ["-e", GUARD, ...mcp.args], env: mcp.env });

/** Text of an MCP content list (text blocks only: image data never reaches events or logs). */
export const contentText = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((c) => (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : "")).join("")
      : "";
