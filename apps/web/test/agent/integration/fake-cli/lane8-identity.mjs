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

/**
 * The exact forms a start time takes, as this module writes them and in no other spelling, so that two different
 * strings of one source always name two different times:
 * - linux: the clock ticks of /proc/<pid>/stat field 22 as the kernel writes them: decimal, no sign, no leading zero,
 *   and no more than the kernel's unsigned 64-bit counter holds;
 * - ps: `ps -o lstart=` in the C locale and UTC, which is strftime "%a %b %e %H:%M:%S %Y" (the day of the month padded
 *   with a space, never a zero), as macOS ps and Linux procps both print it: a real date from 1970 on, whose weekday
 *   is the one that date fell on.
 */
const LINUX_START = /^linux:(0|[1-9]\d{0,19})$/;
const PS_START = /^ps:(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( [1-9]|[12]\d|3[01]) ([01]\d|2[0-3]):([0-5]\d):([0-5]\d) (\d{4})$/;
const UINT64_MAX = 18446744073709551615n;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * A start time as a number that orders the starts of one source (clock ticks for linux, seconds since 1970 for ps), or
 * null when it is not in its source's exact form or names a time that cannot be: ticks past the 64-bit counter, a date
 * that does not exist (Feb 31), a year before 1970, or a weekday the date did not fall on.
 */
export function startValue(start) {
  if (typeof start !== "string") return null;
  const linux = LINUX_START.exec(start);
  if (linux) { const ticks = BigInt(linux[1]); return ticks <= UINT64_MAX ? ticks : null; }
  const ps = PS_START.exec(start);
  if (!ps) return null;
  const [, weekday, mon, day, hh, mm, ss, yyyy] = ps;
  const year = Number(yyyy), month = MONTHS.indexOf(mon), date = Number(day);
  if (year < 1970) return null;
  const ms = Date.UTC(year, month, date, Number(hh), Number(mm), Number(ss)), at = new Date(ms);
  if (at.getUTCFullYear() !== year || at.getUTCMonth() !== month || at.getUTCDate() !== date) return null;
  if (WEEKDAYS[at.getUTCDay()] !== weekday) return null;
  return BigInt(ms / 1000);
}

/**
 * Where a start time came from ("linux" or "ps"), or null when it is not in the exact form that source gives or names
 * a time that cannot be (see startValue): a corrupt, ambiguous or impossible start is no start at all, so it can never
 * be read as a different time from the same source, which would make a live process look gone.
 */
export function startSource(start) {
  if (startValue(start) === null) return null;
  return start.startsWith("linux:") ? "linux" : "ps";
}

/** This machine. */
export const SYSTEM = Object.freeze({
  platform: process.platform,
  self: process.pid,
  readProc(pid, file) {
    try { return readFileSync(`/proc/${pid}/${file}`, "utf8"); } catch { return null; }
  },
  ps: psWith(execFileSync),
  probe: (pid) => { process.kill(pid, 0); },
  kill: (pid, signal) => { process.kill(pid, signal); },
});

/**
 * The OS start time of `pid` as an opaque string, or null when it cannot be read (the process is gone, or neither
 * source is available) or does not come in its source's exact form (see startSource). Linux: field 22 of
 * /proc/<pid>/stat, in clock ticks since boot. macOS: `ps -o lstart=`, read in UTC with the C locale so every process
 * that reads it gets the same text (its resolution there is one second).
 */
export function startOf(pid, sys = SYSTEM) {
  if (!isPid(pid)) return null;
  const stat = sys.readProc(pid, "stat");
  let start = null;
  if (stat !== null) start = `linux:${statFields(stat)?.[19] ?? ""}`;
  else if (sys.platform !== "linux") start = `ps:${sys.ps(["-o", "lstart=", "-p", String(pid)]) ?? ""}`;
  return startSource(start) ? start : null;
}

/** A record of `pid` as it is now: what a later check compares against. */
export const recordOf = (pid, sys = SYSTEM) => ({ pid, start: startOf(pid, sys) });
