import type { ChildProcess } from "node:child_process";
import type { AgentModel, AgentToolName } from "@stash/schema";

export interface Sink {
  init(tools: string[], sessionId: string | null, raw?: readonly unknown[]): void;
  session(id: string): void;
  delta(text: string): void;
  text(text: string): void;
  toolCall(callId: string, name: AgentToolName | null, input: unknown, raw?: string): void;
  toolResult(callId: string, ok: boolean, text: string): void;
  /** Antigravity: the model opened a returned image (sha256 of its bytes); it sees pixels only now. */
  imageOpened?(sha256: string): void;
  done(answer: string, onlyFiller?: boolean): void;
  error(logCode: string): void;
  violation(message: string, detail?: string): void;
}
export interface Launch { bin: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string; stdin: string; }
export interface DriverRun { launch: Launch; handle(e: any, sink: Sink): void; dispose?(): void; }
export interface McpLaunch { command: string; args: string[]; env: Record<string, string>; }
export interface DriverInput {
  model: AgentModel | "grok-4.7"; resume: string | null; system: string; prompt: string; mcp: McpLaunch;
  workRoot: string; conversationId: string; allowed: ReadonlySet<AgentToolName>; own: Set<ChildProcess>; stopped(): boolean;
}
export interface Driver {
  label: string; corrective?: string;
  /** What to tell the user when the CLI ended before it started, from the end of its stderr; null when the cause is not known. */
  startProblem?(stderr: string): string | null;
  prepare(input: DriverInput): Promise<DriverRun>;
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

export function killGroup(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM", onKill?: () => void) {
  if (!child.pid) return;
  const pid = child.pid, send = (sig: NodeJS.Signals) => { try { process.kill(-pid, sig); } catch { /* gone */ } };
  send(signal);
  if (signal !== "SIGKILL") setTimeout(() => { send("SIGKILL"); onKill?.(); }, 2000).unref();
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
