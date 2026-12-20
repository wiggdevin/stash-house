// Shared setup for the lane 8 cross-feature integration tests (not a test file). Everything runs in-process against
// the real route handlers, the real agent runner, the real Stash MCP server (spawned by a scripted fake CLI) and a
// real sync server from the apps/sync test fixture. Nothing here touches the network, a model, the reference library
// or a live service: the library is an empty synthetic library.json in a temp dir and generation stays mock.
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot } from "@stash/data/config";
import type { ChatEvent } from "@stash/schema";
import { isPid, recordOf, startOf, startSource, startValue, statFields, SYSTEM, type IdentitySystem } from "./fake-cli/lane8-identity.mjs";

export { recordOf, startOf, SYSTEM, type IdentitySystem };

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(what: string, probe: () => T | Promise<T>, ms = 20_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

/** An empty, synthetic reference library, so no code path reads the operator's library. */
export function syntheticLibrary(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `stash-lane8-lib-${prefix}-`));
  writeFileSync(join(dir, "library.json"), JSON.stringify({ version: 1, generated: "2026-12-19T00:00:00.000Z", boards: [], items: [] }));
  process.env.STASH_DATA_HOME = dir;
  return dir;
}

const FAKE_CLI = fileURLToPath(new URL("./fake-cli/", import.meta.url));
/** Copies a lane 8 CLI and the identity module it imports into `dir` (executable there) and returns the CLI's path. */
function installCli(dir: string, source: string, name: string): string {
  const target = join(dir, name), identity = join(dir, "lane8-identity.mjs");
  if (!existsSync(identity)) copyFileSync(join(FAKE_CLI, "lane8-identity.mjs"), identity);
  if (!existsSync(target)) { copyFileSync(join(FAKE_CLI, source), target); chmodSync(target, 0o755); }
  return target;
}
/**
 * The scripted fake CLI, copied into `dir`: the path is unique to the test file that owns `dir`. Next to it goes the
 * pid of this process (`<path>.parent`): the runner, which runs in this process, starts the CLI and passes it no
 * environment of its own, so that file is how the CLI learns who its parent must be. Another launcher names itself in
 * LANE8_PARENT_PID instead, which wins (see fake-cli/scripted.mjs).
 */
export const scriptedCli = (dir: string): string => {
  const cli = installCli(dir, "scripted.mjs", "lane8-claude.mjs"), parent = `${cli}.parent`;
  if (!existsSync(parent) || readFileSync(parent, "utf8") !== String(process.pid)) writeFileSync(parent, String(process.pid));
  return cli;
};
/** A stand-in CLI that records its own process and then hangs without starting an MCP server (orphan tests only). */
export const hangingCli = (dir: string): string => installCli(dir, "hanging.mjs", "lane8-hanging-cli.mjs");

export interface Script {
  calls: [string, Record<string, unknown>][];
  /** set to false to finish without waiting at the hold */
  hold?: boolean;
  /** how long the CLI waits at the hold before it gives up on its own (the CLI's default is 60 s) */
  holdMs?: number;
  answer?: string;
}
export interface ScriptFiles { script: string; results: string; pids: string; hold: string }
/** Writes a script for the fake CLI and returns the chat message that points at it plus the files it reports to. */
export function writeScript(dir: string, name: string, script: Script): { message: string; files: ScriptFiles } {
  const base = join(dir, "scripts");
  mkdirSync(base, { recursive: true });
  const files: ScriptFiles = {
    script: join(base, `${name}.json`), results: join(base, `${name}.results.jsonl`), pids: join(base, `${name}.pids`), hold: join(base, `${name}.hold`),
  };
  const { hold = true, ...rest } = script;
  writeFileSync(files.script, JSON.stringify({ ...rest, results: files.results, pids: files.pids, ...(hold ? { hold: files.hold } : {}) }));
  return { message: `Run the lane 8 scenario. lane8-script:${files.script}`, files };
}
export const scriptResults = (files: ScriptFiles): { name: string; input: Record<string, unknown>; isError: boolean; text: string }[] =>
  existsSync(files.results) ? readFileSync(files.results, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
export const releaseHold = (files: ScriptFiles) => writeFileSync(files.hold, "go");
export const atHold = (files: ScriptFiles) => existsSync(`${files.hold}.at`);

/**
 * A process a lane 8 CLI recorded the moment it existed: its pid and the OS start time it had then, and for the CLI
 * itself the id of the run it serves (taken from its own --mcp-config, null when that holds none). This is the shape the
 * CLIs write; what a records file actually holds is checked before any of it is trusted (see ownershipOf).
 */
export interface ProcessRecord { pid: number; start: string | null; run?: string | null }
export interface ScriptProcesses { cli?: ProcessRecord; mcp?: ProcessRecord }
/**
 * A records file as it is now:
 * - none: there is no file yet (its CLI has not recorded itself: the run is starting, or never started);
 * - recorded: exactly what a lane 8 CLI writes, atomically: a JSON object in the compact form JSON.stringify writes
 *   (so no key appears twice), whose keys are `cli` alone, or `cli` and `mcp`, and nothing else (each record is checked
 *   again on its own; see ownershipOf);
 * - malformed: any other file that exists ({}, a bare process record, a misspelled, missing or extra key, an `mcp`
 *   without its `cli`, a key given twice, not compact, not an object, not JSON, empty, unreadable). It is read as
 *   one record that cannot be proven, never as "nothing recorded", so a live process it may name can never make
 *   teardown look clean.
 */
export type RecordsFile = { state: "none" } | { state: "malformed" } | { state: "recorded"; cli: unknown; mcp?: unknown; hasMcp: boolean };
export function readRecords(files: ScriptFiles): RecordsFile {
  let text: string;
  try { text = readFileSync(files.pids, "utf8"); } catch (e) { return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? { state: "none" } : { state: "malformed" }; }
  let v: unknown;
  try { v = JSON.parse(text); } catch { return { state: "malformed" }; }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return { state: "malformed" };
  // Exactly the compact text a CLI writes (JSON.stringify of what it parses to), or nothing: JSON.parse keeps only the
  // last of two equal keys, so a duplicate would drop a record (perhaps of a live process) before any check saw it.
  if (JSON.stringify(v) !== text) return { state: "malformed" };
  const keys = Object.keys(v).sort().join(",");
  if (keys !== "cli" && keys !== "cli,mcp") return { state: "malformed" };
  const { cli, mcp } = v as { cli: unknown; mcp?: unknown };
  return { state: "recorded", cli, mcp, hasMcp: keys === "cli,mcp" };
}
/** What a script's CLI has recorded so far: nothing, its own process, or its own and its MCP server's (as written; {} for a malformed file). */
export function scriptProcesses(files: ScriptFiles): ScriptProcesses {
  const r = readRecords(files);
  return r.state === "recorded" ? ({ cli: r.cli, ...(r.hasMcp ? { mcp: r.mcp } : {}) } as ScriptProcesses) : {};
}
/** The run id the CLI recorded for itself, when its records are well formed and it is a non-empty string. */
function recordedRun(files: ScriptFiles): string | null {
  const r = readRecords(files);
  const cli = (r.state === "recorded" ? r.cli : null) as { run?: unknown } | null;
  return cli !== null && typeof cli === "object" && typeof cli.run === "string" && cli.run.length > 0 ? cli.run : null;
}

/**
 * True while `pid` runs. Fails closed: only ESRCH (no process holds the pid) reads as not running, and so does a
 * process that already exited but is not yet reaped (a zombie: Linux reads its state in /proc, macOS asks ps). When
 * that state cannot be read, a pid that answers signal 0 counts as running.
 */
export function running(pid: number, sys: IdentitySystem = SYSTEM): boolean {
  if (!isPid(pid)) return true;
  try { sys.probe(pid); } catch (e) { return (e as NodeJS.ErrnoException)?.code !== "ESRCH"; }
  const stat = sys.readProc(pid, "stat");
  if (stat !== null) return statFields(stat)?.[0] !== "Z";
  if (sys.platform === "linux") return true;
  const state = sys.ps(["-o", "stat=", "-p", String(pid)]);
  return state === null || !state.startsWith("Z");
}
/** The arguments of `pid`, or null when they cannot be read (Linux reads /proc exactly; macOS asks ps, split on spaces). */
export function argvOf(pid: number, sys: IdentitySystem = SYSTEM): string[] | null {
  if (!isPid(pid)) return null;
  const cmdline = sys.readProc(pid, "cmdline");
  if (cmdline !== null) { const argv = cmdline.split("\0").filter(Boolean); return argv.length ? argv : null; }
  if (sys.platform === "linux") return null;
  const out = sys.ps(["-ww", "-o", "command=", "-p", String(pid)]);
  return out ? out.split(/\s+/) : null;
}
/** The parent pid of `pid`, or null when it cannot be read. */
export function parentOf(pid: number, sys: IdentitySystem = SYSTEM): number | null {
  if (!isPid(pid)) return null;
  const stat = sys.readProc(pid, "stat");
  if (stat !== null) { const ppid = Number(statFields(stat)?.[1]); return isPid(ppid) ? ppid : null; }
  if (sys.platform === "linux") return null;
  const out = sys.ps(["-o", "ppid=", "-p", String(pid)]);
  return out !== null && /^\d+$/.test(out) && isPid(Number(out)) ? Number(out) : null;
}

/**
 * What a recorded process must still be, besides having its recorded start time, before a test may signal it:
 * - file: one of its arguments is exactly this file;
 * - marker: one of its arguments contains this text, which names its own run or start and no other (null: it needs
 *   one, but none is known, so it cannot be proven);
 * - parent: its parent is this pid (this test process, which started it), or "cli": the recorded CLI, itself proven.
 */
export interface RoleIdentity { file: string; marker?: string | null; parent?: number | "cli" }
export interface ProcessIdentity { cli: RoleIdentity; mcp: RoleIdentity }
/** The text an agent run's CLI carries in its --mcp-config argument: the run id the runner gave its MCP server. */
export const runMarker = (runId: string): string => `"STASH_AGENT_RUN":${JSON.stringify(runId)}`;
/** This checkout's Stash MCP server, found the way the runner finds it for every agent run. */
export const stashMcpBin = (): string => join(repoRoot(), "packages", "agent", "bin", "stash-mcp.mjs");
/**
 * Who an agent run of a test file owning `dir` is. Its CLI runs that file's own copy of the fake CLI, was started by
 * this process (the runner runs in it) and carries the run's id: the tracked one, or, before the run's start event
 * arrived, the one the CLI recorded (only a non-empty string counts). Its MCP server runs this checkout's server file
 * and is that proven CLI's child.
 */
export const agentIdentity = (dir: string) => (run: { runId?: string; files?: ScriptFiles }): ProcessIdentity => {
  const runId = run.runId || (run.files && recordedRun(run.files)) || null;
  return { cli: { file: scriptedCli(dir), marker: runId ? runMarker(runId) : null, parent: process.pid }, mcp: { file: stashMcpBin(), parent: "cli" } };
};

/**
 * What a recorded process is now. Only "ours" may ever be signalled. The record is checked first, before anything
 * about the process is compared with it:
 * - unknown: the record is not an object or its pid is not a positive safe integer (0 and negatives name process
 *   groups): nothing is probed or signalled for it.
 * - gone: no process holds the pid (signal 0 answers ESRCH) or the one holding it has exited (a zombie). Nothing runs
 *   there to signal, whatever else the record says.
 * - unknown: the pid runs but the record holds no start time this module wrote (omitted, null, empty, not a string,
 *   or in no known format), or the start time, arguments or parent cannot be read now, or the start time now comes
 *   from another source than the recorded one, or the start time matches while a check of the identity does not.
 * - gone: the pid runs with another start time from the same source, one that the recorded start precedes and that
 *   this test process's own start does not follow (see reusedSince): the recorded process ended and the OS gave its
 *   pid to a new one, whatever that one runs and whatever its arguments say. Any other differing start is unknown.
 * - ours: the pid runs with the recorded start time and matches every check of its role's identity.
 * Unknown is never signalled and never counted as gone, so teardown fails closed.
 */
export type Ownership = "ours" | "gone" | "unknown";
function ownershipOf(rec: unknown, id: RoleIdentity, cli: RecordedProcess | undefined, sys: IdentitySystem): Ownership {
  if (rec === null || typeof rec !== "object") return "unknown";
  const { pid, start: recorded } = rec as { pid?: unknown; start?: unknown };
  if (!isPid(pid)) return "unknown";
  const source = startSource(recorded);
  if (!running(pid, sys)) return "gone";
  if (source === null) return "unknown";
  const start = startOf(pid, sys), argv = argvOf(pid, sys), parent = parentOf(pid, sys);
  if (start === null || argv === null || parent === null) return running(pid, sys) ? "unknown" : "gone";
  if (startSource(start) !== source) return "unknown";
  if (start !== recorded) return reusedSince(recorded as string, start, source, sys) ? "gone" : "unknown";
  if (!argv.includes(id.file)) return "unknown";
  if (id.marker !== undefined && (id.marker === null || !argv.some((a) => a.includes(id.marker!)))) return "unknown";
  if (id.parent === "cli" ? !(cli?.state === "ours" && parent === cli.pid) : id.parent !== undefined && parent !== id.parent) return "unknown";
  return "ours";
}
/**
 * Whether a recorded start that differs from the live one proves the pid was reused. Every process a test records was
 * started, directly or not, by this test process, after it began; and a pid is reused only after its earlier process
 * ended, so by a later one. So the recorded start must be no earlier than this test process's own start and earlier
 * than the start of the process that holds the pid now, all three valid starts of one source. Any other differing
 * start (from the future, from before this test, or with this test's own start unreadable) proves nothing.
 */
function reusedSince(recorded: string, now: string, source: "linux" | "ps", sys: IdentitySystem): boolean {
  const own = startOf(sys.self, sys);
  if (own === null || startSource(own) !== source) return false;
  const [first, was, is] = [startValue(own), startValue(recorded), startValue(now)];
  return first !== null && was !== null && is !== null && first <= was && was < is;
}
/**
 * One entry of a records file and what it is now. `pid` is the recorded pid when it is a valid one, else null; `role`
 * "file" stands for a records file that exists but is malformed (see readRecords).
 */
export interface RecordedProcess { role: keyof ProcessIdentity | "file"; rec: unknown; pid: number | null; state: Ownership }
/** How a leftover is named: its pid, or, for a record without a valid pid, what the record holds. */
export type Leftover = number | string;
const leftover = (p: RecordedProcess, files: ScriptFiles): Leftover =>
  p.pid ?? (p.role === "file" ? `malformed records ${files.pids}` : `${p.role} record ${JSON.stringify(p.rec) ?? String(p.rec)}`);
/** Each process a script's CLI recorded, CLI first, with what it is now. */
export function recordedProcesses(files: ScriptFiles, id: ProcessIdentity, sys: IdentitySystem = SYSTEM): RecordedProcess[] {
  const records = readRecords(files);
  if (records.state === "none") return [];
  if (records.state === "malformed") return [{ role: "file", rec: null, pid: null, state: "unknown" }];
  const entry = (role: keyof ProcessIdentity, rec: unknown, cli?: RecordedProcess): RecordedProcess => {
    const pid = rec !== null && typeof rec === "object" && isPid((rec as { pid?: unknown }).pid) ? (rec as { pid: number }).pid : null;
    return { role, rec, pid, state: ownershipOf(rec, id[role], cli, sys) };
  };
  const c = entry("cli", records.cli);
  return [c, ...(records.hasMcp ? [entry("mcp", records.mcp, c)] : [])];
}
/** Recorded processes not proven gone: ours, or not provable either way (named by pid, or by record when it has none). */
export const notGone = (files: ScriptFiles, id: ProcessIdentity, sys: IdentitySystem = SYSTEM): Leftover[] =>
  recordedProcesses(files, id, sys).filter((p) => p.state !== "gone").map((p) => leftover(p, files));
/**
 * Sends SIGKILL to each recorded process that is "ours", the MCP server first (while its parent is still the proven
 * CLI), reading every identity again immediately before each signal. A process whose identity cannot be proven is left
 * alone and returned as unproven. Between that last read and the signal nothing awaits: for a CLI this process started,
 * the pid cannot even be reaped and reused in between.
 */
export function killRecorded(files: ScriptFiles, id: ProcessIdentity, sys: IdentitySystem = SYSTEM): { killed: number[]; unproven: Leftover[] } {
  const killed: number[] = [], unproven: Leftover[] = [];
  for (const role of ["mcp", "cli", "file"] as const) {
    const p = recordedProcesses(files, id, sys).find((x) => x.role === role);
    if (!p || p.state === "gone") continue;
    if (p.state !== "ours" || p.pid === null) { unproven.push(leftover(p, files)); continue; }
    try { sys.kill(p.pid, "SIGKILL"); killed.push(p.pid); } catch { /* it exited in between */ }
  }
  return { killed, unproven };
}

/** How long a stop waits by default for its runs to end once released, and then once their processes got SIGKILL. */
export const STOP_GRACE_MS = 10_000, STOP_AFTER_KILL_MS = 5_000;
/** What a stop takes beyond its two waits at most: writing releases, reading records and the checks of its last pass. */
export const STOP_SLACK_MS = 2_000;
/** The longest one runGuard stop takes: the budget a hook that calls it must give it (vitest's default is 10 s). */
export const stopBudget = (graceMs = STOP_GRACE_MS, afterKillMs = STOP_AFTER_KILL_MS): number => graceMs + afterKillMs + STOP_SLACK_MS;
/**
 * The time a suite's teardown hook may take: each step's own bound added up, plus slack for the hook itself. Every
 * file gives its afterEach and afterAll this budget explicitly, so cleanup is never cut off halfway by the hook timeout.
 */
export const hookBudget = (...stepsMs: number[]): number => stepsMs.reduce((a, b) => a + b, 0) + STOP_SLACK_MS;
/** How long a teardown may wait for the agent jobs still running (settleJobs) and for a fixture server to stop. */
export const SETTLE_JOBS_MS = 10_000, SERVER_STOP_MS = 10_000;
/** `p`, or undefined once the clock passes `end`, whichever comes first (`p` keeps running; its result is dropped). */
export async function until<T>(p: Promise<T>, end: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), Math.max(0, end - Date.now())); });
  try { return await Promise.race([p, late]); } finally { clearTimeout(timer); }
}
/** Runs `step` but fails it, with `what` in the message, once it takes longer than `ms` (the step keeps running). */
export async function bounded<T>(what: string, ms: number, step: () => Promise<T> | T): Promise<T> {
  let done = false;
  const v = await until(Promise.resolve().then(step).then((x) => { done = true; return x; }), Date.now() + ms);
  if (!done) throw new Error(`${what} took longer than ${ms} ms`);
  return v as T;
}

export interface TrackedRun {
  files: ScriptFiles;
  /** The run's id, once its start event arrives (the test sets it). */
  runId?: string;
  /** The run's chat stream, once its request answered (the test sets it). */
  stream?: { cancel(): unknown; readonly ended: boolean };
  /** Set by the guard: whether the request that starts the run has answered or failed. Until then it may start at any moment. */
  readonly startSettled: boolean;
}
/**
 * The agent runs one test file started, so teardown can end them whatever state a failure left them in. `track` starts
 * a run: it calls `begin` (the request that starts it) itself, so the run is tracked from before that request exists,
 * and it learns when the request settles. The test fills in the run's stream and id as they arrive.
 *
 * A run is over only when every part of its lifecycle is: its start settled; its stream ended (if it got one); its run
 * left `liveRunIds` (by its id, the tracked one or the one its CLI recorded; while neither is known, no live run that
 * no other tracked run claims may be left, since that one may be it); and its records file holds nothing not proven
 * gone (none yet, after all that, means it never started a CLI; a malformed one is never proven).
 *
 * `stop` releases each live run's hold, cancels its stream, or, when its request answered with a response no stream
 * reads yet, that response's body (the runner then stops its process group), and waits until the run is over. A run
 * still not over after `graceMs` gets SIGKILL sent to those recorded processes proven "ours" just before the signal,
 * and `stop` then throws, so a hang fails the file instead of being swallowed. A run stays tracked until it is proven
 * over, so a later `stop` takes it up again (a start that settles late, records that appear late). A recorded process
 * whose identity cannot be proven is never signalled and also fails `stop`. Nothing else is ever signalled.
 */
export function runGuard(liveRunIds: () => Iterable<string>, identity: (run: TrackedRun) => ProcessIdentity, sys: IdentitySystem = SYSTEM) {
  type Run = { -readonly [K in keyof TrackedRun]: TrackedRun[K] } & { answer?: unknown; quieted?: "stream" | "body" };
  const live = new Set<Run>(), all = new Set<Run>();
  const idOf = (r: Run) => r.runId || recordedRun(r.files) || null;
  /** What still keeps `r` from being over, in words; empty once it is over. */
  const pending = (r: Run): string[] => {
    const why: string[] = [];
    if (!r.startSettled) why.push("its start has not settled");
    if (r.stream && !r.stream.ended) why.push("its stream has not ended");
    const id = idOf(r), liveIds = [...liveRunIds()];
    if (id && liveIds.includes(id)) why.push(`its run ${id} is live`);
    if (!id) {
      const claimed = new Set([...all].filter((x) => x !== r).map(idOf));
      const unclaimed = liveIds.filter((x) => !claimed.has(x));
      if (unclaimed.length) why.push(`live run ${unclaimed.join(", ")} may be its own`);
    }
    const left = notGone(r.files, identity(r), sys);
    if (left.length) why.push(`its recorded ${left.join(", ")} not proven gone`);
    return why;
  };
  const over = (r: Run) => pending(r).length === 0;
  /** Asks a stopping run to end: through its stream once it has one, else through the body of the response it got. */
  const quiet = async (r: Run) => {
    if (r.stream) { if (r.quieted !== "stream") { r.quieted = "stream"; await r.stream.cancel(); } return; }
    const body = r.answer instanceof Response ? r.answer.body : null;
    if (r.quieted || !body || body.locked) return;
    r.quieted = "body";
    await body.cancel().catch(() => undefined);
  };
  /** Waits until `r` is over or the clock passes `end`, asking it to end on each pass; true once it is over. */
  const settle = async (r: Run, end: number) => {
    for (;;) {
      // A stream or body whose cancel never settles cannot hold the teardown past its deadline.
      await until(quiet(r), end);
      if (over(r) || Date.now() >= end) return over(r);
      await sleep(Math.min(25, end - Date.now()));
    }
  };
  return {
    track<T>(files: ScriptFiles, begin: () => T | Promise<T>): { run: TrackedRun; started: Promise<T> } {
      const r: Run = { files, startSettled: false };
      live.add(r); all.add(r);
      let started: Promise<T>;
      try { started = Promise.resolve(begin()); } catch (e) { started = Promise.reject(e); }
      // Registered before the caller can await `started`, so the run is settled by the time the caller resumes.
      started.then((v) => { r.answer = v; r.startSettled = true; }, () => { r.startSettled = true; });
      return { run: r, started };
    },
    /** The runs not yet proven over, in the order they were tracked. */
    get live(): TrackedRun[] { return [...live]; },
    /**
     * What any run this guard ever tracked may still have running: recorded processes not proven gone, and, for a run
     * never proven over, what keeps it from being over. Fixtures stay while this is not empty.
     */
    leftovers: (): Leftover[] => [...all].flatMap((r) => {
      const left = notGone(r.files, identity(r), sys);
      if (left.length || !live.has(r) || over(r)) return left;
      return [`run of ${r.files.script}: ${pending(r).join("; ")}`];
    }),
    /**
     * Ends every live run within one shared budget, however many there are: all are released and asked to end at once
     * and get `graceMs` together; those still going then get SIGKILL (see above) and `afterKillMs` together. So a stop
     * settles within stopBudget(graceMs, afterKillMs), which is what a hook that calls it must allow.
     */
    async stop(graceMs = STOP_GRACE_MS, afterKillMs = STOP_AFTER_KILL_MS): Promise<void> {
      const runs = [...live];
      for (const r of runs) if (existsSync(dirname(r.files.hold))) writeFileSync(r.files.hold, "teardown");
      const graceEnd = Date.now() + graceMs;
      const ended = await Promise.all(runs.map((r) => settle(r, graceEnd)));
      const stuck = runs.filter((r, i) => (ended[i] ? (live.delete(r), false) : true));
      const forced = stuck.map((r) => killRecorded(r.files, identity(r), sys));
      const killEnd = Date.now() + afterKillMs;
      const endedAfterKill = await Promise.all(stuck.map((r) => settle(r, killEnd)));
      const problems = stuck.map((r, i) => {
        const { killed, unproven } = forced[i]!;
        if (endedAfterKill[i]) live.delete(r);
        return `run ${idOf(r) ?? "(id not known)"} of ${r.files.script} was still going after ${graceMs} ms` +
          (killed.length ? `; sent SIGKILL to its own ${killed.join(", ")}` : "") +
          (unproven.length ? `; did not signal ${unproven.join(", ")}: identity not proven` : "") +
          (endedAfterKill[i] ? "" : `; still not over, so still tracked: ${pending(r).join("; ")}`);
      });
      if (problems.length) throw new Error(`agent teardown: ${problems.join(" | ")}`);
    },
  };
}

/** Parses an MCP tool result text (optionally wrapped in the untrusted-data line) as JSON. */
export function toolJson(text: string): any {
  const body = text.replace(/^\[untrusted[^\]]*\]\n?/, "");
  return JSON.parse(body);
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Reply = Promise<Response> | Response;
/** A route module without path parameters, such as app/api/saves/route.ts. */
type PlainModule = Partial<Record<Method, (req: Request) => Reply>>;
/** A route module under one dynamic segment named K, such as app/api/saves/[id]/route.ts (K = "id"). */
type ParamModule<K extends string> = Partial<Record<Method, (req: Request, ctx: { params: Promise<Record<K, string>> }) => Reply>>;
export interface RouteEntry { pattern: RegExp; call(method: Method, req: Request, match: RegExpExecArray): Reply | null }

/** A route without path parameters. */
export const plainRoute = (pattern: RegExp, mod: PlainModule): RouteEntry =>
  ({ pattern, call: (method, req) => mod[method]?.(req) ?? null });
/** A route whose pattern captures its one dynamic segment, `name`, as the first group; called with { params } as Next does. */
export const paramRoute = <K extends string>(pattern: RegExp, name: K, mod: ParamModule<K>): RouteEntry =>
  ({ pattern, call: (method, req, match) => mod[method]?.(req, { params: Promise.resolve({ [name]: decodeURIComponent(match[1]!) } as Record<K, string>) }) ?? null });
/** A route under one [id] segment. */
export const idRoute = (pattern: RegExp, mod: ParamModule<"id">): RouteEntry => paramRoute(pattern, "id", mod);

/** Dispatches a Request to imported Next route modules by path, the way the app router would. Unknown paths: null. */
export function apiRouter(entries: RouteEntry[], unknown: string[] = []) {
  return async (req: Request): Promise<Response | null> => {
    const url = new URL(req.url), method = req.method.toUpperCase() as Method;
    for (const e of entries) {
      const m = e.pattern.exec(url.pathname);
      if (!m) continue;
      return (await e.call(method, req, m)) ?? Response.json({ error: "method not allowed" }, { status: 405 });
    }
    unknown.push(`${method} ${url.pathname}`);
    return null;
  };
}

/** The shared fixture ports (apps/sync/test/fixture.ts reserveTestPort). */
export const FIXTURE_PORTS: readonly number[] = [5540, 5541, 5542, 5543, 5544, 5545];
/**
 * Why an API origin is not a file's own, empty when it is: it must be 127.0.0.1 on a port outside FIXTURE_PORTS, and
 * FIXTURE_PORTS must still be the list reserveTestPort walks, so a change there cannot leave this check on stale ports.
 */
export function apiPortProblems(origin: string): string[] {
  const url = new URL(origin), problems: string[] = [];
  if (url.hostname !== "127.0.0.1") problems.push(`host ${url.hostname} is not 127.0.0.1`);
  if (FIXTURE_PORTS.includes(Number(url.port))) problems.push(`port ${url.port} is a shared fixture port`);
  const fixture = readFileSync(new URL("../../../../sync/test/fixture.ts", import.meta.url), "utf8");
  if (!fixture.includes(`[${FIXTURE_PORTS.join(", ")}]`)) problems.push("FIXTURE_PORTS is not the list reserveTestPort walks");
  return problems;
}
/**
 * The sync server and fixture API of test/agent/server/helpers.ts startSyncHttp, the same in every way but one: the API
 * listens on a port the OS picks, not on one from the shared fixture ports. Those pass from file to file during a run,
 * and other files aim at fixture ports they do not hold (several stub STASH_SYNC_URL to ws://127.0.0.1:5541), so an API
 * on one can receive another file's WebSocket attempts, which reach its router as "GET /". A file that fails on every
 * request it cannot route (S2) would then fail on traffic that is not its own.
 */
export async function startSyncHttpOwnPort(dir: string, route: (req: Request) => Promise<Response | null>, syncOpts?: Record<string, unknown>) {
  const { fixtureGrant, startTestSync } = await import("../../../../sync/test/fixture");
  const sync = await startTestSync({ dbPath: join(dir, "canvas.db"), ...syncOpts } as never);
  process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`;
  let origin = "";
  const http = createServer(async (req, res) => {
    const path = req.url ?? "";
    if (/^\/api\/canvases\/[^/]+\/sync-grant$/.test(path)) {
      const g = fixtureGrant(path.split("/")[3]!);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ token: g.token, documentName: g.name, expiresAt: g.expiresAt }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const method = req.method ?? "GET";
    const r = await route(new Request(`${origin}${path}`, { method, headers, ...(method === "GET" || method === "HEAD" ? {} : { body: Buffer.concat(chunks) }) }));
    res.writeHead(r?.status ?? 404, { "content-type": r?.headers.get("content-type") ?? "application/json" });
    res.end(r ? Buffer.from(await r.arrayBuffer()) : "{}");
  });
  try {
    await new Promise<void>((resolve, reject) => { http.once("error", reject); http.listen(0, "127.0.0.1", () => resolve()); });
  } catch (e) { await sync.stop(); throw e; }
  origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  return {
    sync, origin,
    async stop() { await new Promise((r) => http.close(r)); await sync.stop(); },
  };
}

/** Reads a chat NDJSON stream in the background and answers every client_command like a browser tab would. */
export function chatStream(res: Response, ack: (e: Extract<ChatEvent, { type: "client_command" }>) => Promise<void>) {
  const reader = res.body!.getReader(), dec = new TextDecoder(), events: ChatEvent[] = [];
  let buf = "", ended = false;
  const done = (async () => {
    for (;;) {
      let r: ReadableStreamReadResult<Uint8Array>;
      try { r = await reader.read(); } catch { break; }
      if (r.done) break;
      buf += dec.decode(r.value, { stream: true });
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const e = JSON.parse(buf.slice(0, i)) as ChatEvent;
        buf = buf.slice(i + 1);
        events.push(e);
        if (e.type === "client_command") void ack(e).catch(() => undefined);
      }
    }
    ended = true;
  })();
  return {
    events,
    get ended() { return ended; },
    done,
    first: <T extends ChatEvent["type"]>(type: T) => waitFor(`a ${type} event`, () => events.find((e) => e.type === type) as Extract<ChatEvent, { type: T }> | undefined),
    cancel: () => reader.cancel().catch(() => undefined),
  };
}
