/** The process groups of one run: the CLI's own, and the MCP server's, which its guard puts in a group of its own. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

export const groupAlive = (pid: number): boolean => { try { process.kill(-pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
const send = (pid: number, signal: NodeJS.Signals) => { try { process.kill(-pid, signal); } catch { /* gone */ } };
export const MCP_SCRIPT = "stash-motion-mcp.mjs";

/** Group leaders the guards wrote down. A number may have gone to another program since, so only a leader that runs our MCP script counts; `checked` keeps the answers. */
export function mcpGroups(pidFile: string, checked: Map<number, boolean>): number[] {
  let pids: number[];
  try { pids = readFileSync(pidFile, "utf8").split("\n").map(Number).filter((n) => Number.isSafeInteger(n) && n > 1 && n !== process.pid && groupAlive(n)); } catch { return []; }
  const ours = (pid: number) => { try { return execFileSync("/bin/ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).includes(MCP_SCRIPT); } catch { return null; } };
  // No answer (a slow machine) is not a no: it is asked again the next time.
  return pids.filter((pid) => { if (!checked.has(pid)) { const is = ours(pid); if (is === null) return false; checked.set(pid, is); } return checked.get(pid); });
}

/**
 * TERM, then KILL after `graceMs`, then KILL again once a second, until none is left and `quiet` says so. It returns
 * only then, with whether any needed KILL: `late` hears how many are still alive when that takes longer than it should.
 */
export async function endGroups(groups: () => number[], quiet: () => boolean, graceMs: number, late: (alive: number) => void): Promise<boolean> {
  const began = Date.now(), told = new Set<number>();
  let killAt = began + graceMs, lateAt = began + graceMs + 3000, killed = false;
  for (;;) {
    const left = groups(), now = Date.now();
    // A group may appear while a preparation winds down, so each one gets its own TERM.
    for (const pid of left) if (!told.has(pid)) { told.add(pid); send(pid, "SIGTERM"); }
    if (!left.length && quiet()) return killed;
    if (now >= killAt) { for (const pid of left) { killed = true; send(pid, "SIGKILL"); } killAt = now + 1000; }
    if (now >= lateAt) { late(left.length); lateAt = Infinity; }
    await sleep(now > began + graceMs + 3000 ? 500 : 40, undefined, { ref: false });
  }
}
/** For the last moment of the server: no timer runs any more, so this is KILL at once. */
export const killNow = (groups: number[]): void => { for (const pid of groups) send(pid, "SIGKILL"); };
