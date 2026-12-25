import type { ChildProcess } from "node:child_process";
import { AGENT_MCP_NAME, AGENT_TOOL_NAMES, type AgentModel, type AgentToolName, type MotionModel } from "@stash/schema";

export interface Sink<N extends string = AgentToolName> {
  init(tools: string[], sessionId: string | null, raw?: readonly unknown[]): void;
  session(id: string): void;
  delta(text: string): void;
  text(text: string): void;
  toolCall(callId: string, name: N | null, input: unknown, raw?: string): void;
  toolResult(callId: string, ok: boolean, text: string): void;
  /** Antigravity: the model opened a returned image (sha256 of its bytes); it sees pixels only now. */
  imageOpened?(sha256: string): void;
  done(answer: string, onlyFiller?: boolean): void;
  error(logCode: string): void;
  violation(message: string, detail?: string): void;
}
export interface Launch { bin: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string; stdin: string;
  /** Where the output goes instead of a pipe; the caller creates it and reads it as it grows, the driver removes it. */
  stdoutFile?: string;
  /** The environment made again at the moment of the spawn, for values that run down, such as time left. It throws when there is none. */
  freshEnv?(): NodeJS.ProcessEnv; }
export interface DriverRun<N extends string = AgentToolName> { launch: Launch; handle(e: any, sink: Sink<N>): void; dispose?(): void; }
export interface McpLaunch { command: string; args: string[]; env: Record<string, string>; }
/** The one MCP server a run may use, and how each CLI is set up for it. The default is the chat server (STASH_SURFACE). */
export interface ToolSurface<N extends string = AgentToolName> {
  /** MCP server name: tools are called as mcp__<server>__<name> (Claude, Codex) or mcp_<server>_<name> (Antigravity). */
  server: string;
  names: readonly N[];
  /** Tools whose results carry images. Antigravity opens those from files, checked against the run's receipts. */
  sight: ReadonlySet<N>;
  /** How many images one run may open, when that differs from the chat's. */
  imageReads?: number;
  codex: {
    /** null: the server's own Codex CLI. A wrapper keeps its own sign-in, so `signIn` is false and no login is linked. */
    bin: string | null; signIn: boolean; effort: string; tier: string | null;
    /** The catalogue entry the model's own is built from when the CLI does not list the model; null refuses that. */
    template: string | null;
    env?(): Record<string, string>;
    /** For a wrapper that leaves its output pipe non-blocking: Codex ends with EAGAIN on a long line there, but not in a file. */
    outputToFile?: boolean;
  };
  /** Characters of one tool call the Antigravity hook reads; a longer call is refused by it. */
  hookChars: number;
  /** The run's own time limit; null: the server's (STASH_AGENT_TIMEOUT_MS). */
  timeoutMs: number | null;
  /** One-off runs that are never resumed keep no session files. */
  ephemeral: boolean;
}
export const STASH_SURFACE: ToolSurface = {
  server: AGENT_MCP_NAME, names: AGENT_TOOL_NAMES, sight: new Set<AgentToolName>(["view_items", "view_frame"]),
  codex: { bin: null, signIn: true, effort: "medium", tier: "priority", template: null },
  hookChars: 1e6, timeoutMs: null, ephemeral: false,
};
export interface DriverInput<N extends string = AgentToolName> {
  model: AgentModel | MotionModel | "grok-4.7"; resume: string | null; system: string; prompt: string; mcp: McpLaunch;
  workRoot: string; conversationId: string; allowed: ReadonlySet<N>; own: Set<ChildProcess>; stopped(): boolean;
  surface?: ToolSurface<N>;
}
export const surfaceOf = <N extends string>(i: DriverInput<N>): ToolSurface<N> => i.surface ?? (STASH_SURFACE as unknown as ToolSurface<N>);
export interface Driver {
  label: string; corrective?: string;
  /** What to tell the user when the CLI ended before it started, from the end of its stderr; null when the cause is not known. */
  startProblem?(stderr: string): string | null;
  prepare(input: DriverInput): Promise<DriverRun>;
}
/** A driver that can also run another MCP server than chat's, given as `surface`. */
export interface SurfaceDriver extends Driver {
  prepare<N extends string = AgentToolName>(input: DriverInput<N>): Promise<DriverRun<N>>;
}

export const SESSION_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const str = (v: unknown) => (typeof v === "string" ? v : "");
export const logRaw = (v: unknown, fallback: string): string =>
  typeof v === "string" ? v || fallback : v === undefined || v === null ? fallback : "malformed";

export const CHILD_ENV_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "TMPDIR", "SHELL", "TERM", "CLAUDE_CONFIG_DIR"];

export function childEnv(source: NodeJS.ProcessEnv = process.env, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) if (v !== undefined && (CHILD_ENV_KEYS.includes(k) || /^LC_[A-Z_]+$/.test(k))) out[k] = v;
  return { ...out, ...extra } as NodeJS.ProcessEnv;
}

export function killGroup(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM", onKill?: () => void, graceMs = 2000) {
  if (!child.pid) return;
  const pid = child.pid, send = (sig: NodeJS.Signals) => { try { process.kill(-pid, sig); } catch { /* gone */ } };
  send(signal);
  if (signal !== "SIGKILL") setTimeout(() => { send("SIGKILL"); onKill?.(); }, graceMs).unref();
}

const GUARD =
  `const c=require("child_process").spawn(process.execPath,process.argv.slice(1),{stdio:["pipe","inherit","inherit"],detached:true});` +
  `const pf=process.env.STASH_AGENT_PIDFILE;if(pf&&c.pid)try{require("fs").appendFileSync(pf,c.pid+"\\n")}catch{}` +
  `const k=(s)=>{try{process.kill(-c.pid,s)}catch{}};` +
  `const end=()=>{k("SIGTERM");setTimeout(()=>k("SIGKILL"),2000).unref()};process.stdin.pipe(c.stdin);` +
  `process.stdin.on("end",end);process.stdin.on("error",end);for(const s of["SIGTERM","SIGINT","SIGHUP"])process.on(s,end);` +
  `c.on("exit",(code)=>{k("SIGKILL");process.exit(code??0)});`;

export const guarded = (mcp: McpLaunch): McpLaunch => ({ command: process.execPath, args: ["-e", GUARD, ...mcp.args], env: mcp.env });

export const contentText = (content: unknown): string =>
  typeof content === "string" ? content
    : Array.isArray(content) ? content.map((c) => (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : "")).join("")
    : "";
