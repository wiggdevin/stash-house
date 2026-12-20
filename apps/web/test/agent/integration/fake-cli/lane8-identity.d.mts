/** Every read of the OS that process identity makes: this machine (SYSTEM) or a test's synthetic stand-in. */
export interface IdentitySystem {
  readonly platform: NodeJS.Platform;
  /** The pid of the process reading: the test process, which starts (directly or not) every process it records. */
  readonly self: number;
  /** /proc/<pid>/<file> as text, or null when it cannot be read (not Linux, gone, or not allowed). */
  readProc(pid: number, file: "stat" | "cmdline"): string | null;
  /** One bounded ps call: its trimmed output, or null on any failure, timeout, overflow or empty answer. */
  ps(args: string[]): string | null;
  /** Signal 0: returns when some process holds `pid`, throws (ESRCH when none does) otherwise. */
  probe(pid: number): void;
  kill(pid: number, signal: NodeJS.Signals): void;
}
export interface PsOptions {
  encoding: "utf8";
  env: NodeJS.ProcessEnv;
  timeout: number;
  killSignal: "SIGKILL";
  maxBuffer: number;
  stdio: ["ignore", "pipe", "ignore"];
}
/** The longest one ps call may run before it is killed and its answer read as null. */
export const PS_TIMEOUT_MS: number;
/** The most output one ps call may write before it is killed and its answer read as null. */
export const PS_MAX_BUFFER: number;
/** The options of every ps call: bounded in time and output, C locale and UTC. */
export function psOptions(): PsOptions;
/** A ps runner over `exec`: ps's trimmed output, or null on any error or none. */
export function psWith(exec: (file: string, args: string[], options: PsOptions) => unknown): (args: string[]) => string | null;
/** True for a pid that names one process: a positive safe integer. */
export function isPid(pid: unknown): pid is number;
/** The fields of a /proc/<pid>/stat line after the command name (state first, then ppid, ...), or null. */
export function statFields(stat: string): string[] | null;
/** A start time as a number that orders the starts of one source, or null when it is malformed or impossible. */
export function startValue(start: unknown): bigint | null;
/** Where a start time came from, or null when it is not in that source's exact form or names a time that cannot be. */
export function startSource(start: unknown): "linux" | "ps" | null;
/** This machine. */
export const SYSTEM: IdentitySystem;
/** The OS start time of `pid` as an opaque string, or null when it cannot be read. */
export function startOf(pid: number, sys?: IdentitySystem): string | null;
/** A record of `pid` as it is now: what a later check compares against. */
export function recordOf(pid: number, sys?: IdentitySystem): { pid: number; start: string | null };
