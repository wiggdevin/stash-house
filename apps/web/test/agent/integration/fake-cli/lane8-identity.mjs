// Process identity for the lane 8 integration tests (not a test file). A pid alone does not name a process: the OS
// reuses it once the process is gone. A pid together with the time the OS started that process does. The fake CLI
// records both for itself and for its MCP server the moment each exists, and test teardown signals a recorded pid only
// after reading its start time again, just before the signal, and finding the same value (harness.ts adds the checks
// that tie the process to its run: its exact file, its run's id and its parent).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * The OS start time of `pid` as an opaque string, or null when it cannot be read (the process is gone, or neither
 * source is available). Linux: field 22 of /proc/<pid>/stat, in clock ticks since boot. macOS: `ps -o lstart=`, read
 * in UTC with the C locale so every process that reads it gets the same text (its resolution there is one second).
 */
export function startOf(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[19] ? `linux:${fields[19]}` : null;
  } catch { /* not Linux, or gone */ }
  if (process.platform === "linux") return null;
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).trim();
    return out ? `ps:${out}` : null;
  } catch { return null; }
}

/** A record of `pid` as it is now: what a later check compares against. */
export const recordOf = (pid) => ({ pid, start: startOf(pid) });
