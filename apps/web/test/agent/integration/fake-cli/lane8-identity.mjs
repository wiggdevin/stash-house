// Process identity for the lane 8 integration tests (not a test file). A pid alone does not name a process: the OS
// reuses it once the process is gone. A pid together with the time the OS started that process does. The fake CLI
// records both for itself and for its MCP server the moment each exists, and test teardown signals a recorded pid only
// after reading its start time again, just before the signal, and finding the same value (harness.ts adds the checks
// that tie the process to its run: its exact file, its run's id and its parent).
//
// Every read of the OS goes through an IdentitySystem: SYSTEM reads this machine, and a test can pass a synthetic one
// instead, so identity and timeout cases need no real process and send no signal. On macOS each read is one `ps` call,
// always run through psWith: bounded in time and in output, in the C locale and UTC, and read as null (unreadable) on
// any failure, timeout or empty answer. Unreadable never proves anything: the caller treats it as unknown.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** The longest one ps call may run before it is killed and its answer read as null. */
export const PS_TIMEOUT_MS = 2_000;
/** The most output one ps call may write before it is killed (ENOBUFS) and its answer read as null. */
export const PS_MAX_BUFFER = 4 * 1024 * 1024;

/** The options of every ps call: bounded in time and output, C locale and UTC so every reader gets the same text. */
export const psOptions = () => ({
  encoding: "utf8",
  env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  timeout: PS_TIMEOUT_MS,
  killSignal: "SIGKILL",
  maxBuffer: PS_MAX_BUFFER,
  stdio: ["ignore", "pipe", "ignore"],
});

/** A ps runner over `exec` (execFileSync, or a test's stand-in): ps's trimmed output, or null on any error or none. */
export const psWith = (exec) => (args) => {
  try {
    const out = exec("ps", args, psOptions());
    const text = (typeof out === "string" ? out : String(out ?? "")).trim();
    return text || null;
  } catch { return null; }
};

/** True for a pid that names one process: a positive safe integer (0 and negatives name process groups). */
export const isPid = (pid) => Number.isSafeInteger(pid) && pid > 0;

/** The fields of a /proc/<pid>/stat line after the command name (state first, then ppid, ...), or null. */
export function statFields(stat) {
  const close = typeof stat === "string" ? stat.lastIndexOf(")") : -1;
  return close < 0 ? null : stat.slice(close + 2).split(" ");
}

/** Where a recorded start time came from ("linux" or "ps"), or null when it is not one this module writes. */
export function startSource(start) {
  if (typeof start !== "string") return null;
  if (/^linux:\d+$/.test(start)) return "linux";
  if (/^ps:\S(?:.*\S)?$/.test(start)) return "ps";
  return null;
}

/** This machine. */
export const SYSTEM = Object.freeze({
  platform: process.platform,
  readProc(pid, file) {
    try { return readFileSync(`/proc/${pid}/${file}`, "utf8"); } catch { return null; }
  },
  ps: psWith(execFileSync),
  probe: (pid) => { process.kill(pid, 0); },
  kill: (pid, signal) => { process.kill(pid, signal); },
});

/**
 * The OS start time of `pid` as an opaque string, or null when it cannot be read (the process is gone, or neither
 * source is available). Linux: field 22 of /proc/<pid>/stat, in clock ticks since boot. macOS: `ps -o lstart=`, read
 * in UTC with the C locale so every process that reads it gets the same text (its resolution there is one second).
 */
export function startOf(pid, sys = SYSTEM) {
  if (!isPid(pid)) return null;
  const stat = sys.readProc(pid, "stat");
  if (stat !== null) {
    const ticks = statFields(stat)?.[19];
    return ticks && /^\d+$/.test(ticks) ? `linux:${ticks}` : null;
  }
  if (sys.platform === "linux") return null;
  const out = sys.ps(["-o", "lstart=", "-p", String(pid)]);
  return out ? `ps:${out}` : null;
}

/** A record of `pid` as it is now: what a later check compares against. */
export const recordOf = (pid, sys = SYSTEM) => ({ pid, start: startOf(pid, sys) });
