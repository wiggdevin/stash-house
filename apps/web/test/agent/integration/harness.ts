// Shared setup for the lane 8 cross-feature integration tests (not a test file). Everything runs in-process against
// the real route handlers, the real agent runner, the real Stash MCP server (spawned by a scripted fake CLI) and a
// real sync server from the apps/sync test fixture. Nothing here touches the network, a model, the reference library
// or a live service: the library is an empty synthetic library.json in a temp dir and generation stays mock.
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot } from "@stash/data/config";
import type { ChatEvent } from "@stash/schema";
import { recordOf, startOf } from "./fake-cli/lane8-identity.mjs";

export { recordOf, startOf };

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
/** The scripted fake CLI, copied into `dir`: the path is unique to the test file that owns `dir`. */
export const scriptedCli = (dir: string): string => installCli(dir, "scripted.mjs", "lane8-claude.mjs");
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
 * itself the id of the run it serves (taken from its own --mcp-config, null when that holds none).
 */
export interface ProcessRecord { pid: number; start: string | null; run?: string | null }
export interface ScriptProcesses { cli?: ProcessRecord; mcp?: ProcessRecord }
/** What a script's CLI has recorded so far: nothing, its own process, or its own and its MCP server's. */
export function scriptProcesses(files: ScriptFiles): ScriptProcesses {
  try { return JSON.parse(readFileSync(files.pids, "utf8")) as ScriptProcesses; } catch { return {}; }
}

/**
 * True while `pid` runs. A process that exited is not running, even before its parent reaps it (a zombie: Linux reads
 * its state in /proc, macOS asks ps). When the state cannot be read, a pid that answers signal 0 counts as running.
 */
export function running(pid: number): boolean {
  try { process.kill(pid, 0); } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
  try { return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { /* not Linux, or gone */ }
  if (process.platform === "linux") return true;
  try { return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z"); } catch { return true; }
}
/** The arguments of `pid`, or null when they cannot be read (Linux reads /proc exactly; macOS asks ps, split on spaces). */
export function argvOf(pid: number): string[] | null {
  try { const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean); return argv.length ? argv : null; } catch { /* not Linux, or gone */ }
  if (process.platform === "linux") return null;
  try { const out = execFileSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim(); return out ? out.split(/\s+/) : null; } catch { return null; }
}
/** The parent pid of `pid`, or null when it cannot be read. */
export function parentOf(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8"), ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
  } catch { /* not Linux, or gone */ }
  if (process.platform === "linux") return null;
  try { const out = execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim(); return /^\d+$/.test(out) ? Number(out) : null; } catch { return null; }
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
 * arrived, the one the CLI recorded. Its MCP server runs this checkout's server file and is that proven CLI's child.
 */
export const agentIdentity = (dir: string) => (run: { runId?: string; files?: ScriptFiles }): ProcessIdentity => {
  const runId = run.runId ?? (run.files && scriptProcesses(run.files).cli?.run) ?? null;
  return { cli: { file: scriptedCli(dir), marker: runId ? runMarker(runId) : null, parent: process.pid }, mcp: { file: stashMcpBin(), parent: "cli" } };
};

/**
 * What a recorded process is now. Only "ours" may ever be signalled.
 * - gone: the pid does not run, or runs with another start time: the recorded process ended and the OS gave its pid to
 *   a new one, whatever that one runs and whatever its arguments say.
 * - ours: the pid runs with the recorded start time and matches every check of its role's identity.
 * - unknown: anything else: the start time, arguments or parent cannot be read, the record holds no start time, or the
 *   start time matches while a check of the identity does not. Never signalled, and never counted as gone, so
 *   teardown fails closed.
 */
export type Ownership = "ours" | "gone" | "unknown";
function ownershipOf(rec: ProcessRecord, id: RoleIdentity, cli?: RecordedProcess): Ownership {
  if (!running(rec.pid)) return "gone";
  const start = startOf(rec.pid), argv = argvOf(rec.pid), parent = parentOf(rec.pid);
  if (start === null || argv === null || parent === null) return running(rec.pid) ? "unknown" : "gone";
  if (rec.start !== null && start !== rec.start) return "gone";
  if (rec.start === null || !argv.includes(id.file)) return "unknown";
  if (id.marker !== undefined && (id.marker === null || !argv.some((a) => a.includes(id.marker!)))) return "unknown";
  if (id.parent === "cli" ? !(cli?.state === "ours" && parent === cli.rec.pid) : id.parent !== undefined && parent !== id.parent) return "unknown";
  return "ours";
}
export interface RecordedProcess { role: keyof ProcessIdentity; rec: ProcessRecord; state: Ownership }
/** Each process a script's CLI recorded, CLI first, with what it is now. */
export function recordedProcesses(files: ScriptFiles, id: ProcessIdentity): RecordedProcess[] {
  const { cli, mcp } = scriptProcesses(files);
  const c: RecordedProcess | undefined = cli && { role: "cli", rec: cli, state: ownershipOf(cli, id.cli) };
  return [...(c ? [c] : []), ...(mcp ? [{ role: "mcp" as const, rec: mcp, state: ownershipOf(mcp, id.mcp, c) }] : [])];
}
/** Recorded pids not proven gone: ours, or running with an identity that cannot be proven either way. */
export const notGone = (files: ScriptFiles, id: ProcessIdentity): number[] =>
  recordedProcesses(files, id).filter((p) => p.state !== "gone").map((p) => p.rec.pid);
/**
 * Sends SIGKILL to each recorded process that is "ours", the MCP server first (while its parent is still the proven
 * CLI), reading every identity again immediately before each signal. A process whose identity cannot be proven is left
 * alone and returned as unproven. Between that last read and the signal nothing awaits: for a CLI this process started,
 * the pid cannot even be reaped and reused in between.
 */
export function killRecorded(files: ScriptFiles, id: ProcessIdentity): { killed: number[]; unproven: number[] } {
  const killed: number[] = [], unproven: number[] = [];
  for (const role of ["mcp", "cli"] as const) {
    const p = recordedProcesses(files, id).find((x) => x.role === role);
    if (!p || p.state === "gone") continue;
    if (p.state === "unknown") { unproven.push(p.rec.pid); continue; }
    try { process.kill(p.rec.pid, "SIGKILL"); killed.push(p.rec.pid); } catch { /* it exited in between */ }
  }
  return { killed, unproven };
}

export interface TrackedRun {
  files: ScriptFiles;
  runId?: string;
  stream?: { cancel(): unknown; readonly ended: boolean };
}
/**
 * The agent runs one test file started, so teardown can end them whatever state a failure left them in: register a
 * run with `track` before starting it and fill in its id and stream as they arrive. `stop` releases each run's hold,
 * cancels its stream (the runner then stops its process group), and waits until the run has left `liveRunIds`, its
 * stream has ended and its recorded CLI and MCP server are gone (`identity` says who they must be). A run that is still
 * not over after `graceMs` gets SIGKILL sent to those recorded processes proven "ours" just before the signal, and
 * `stop` then throws, so a hang fails the file instead of being swallowed. A recorded process whose identity cannot be
 * proven is never signalled and also fails `stop`. Nothing else is ever signalled.
 */
export function runGuard(liveRunIds: () => Iterable<string>, identity: (run: TrackedRun) => ProcessIdentity) {
  const live = new Set<TrackedRun>(), all = new Set<TrackedRun>();
  const over = (r: TrackedRun) =>
    notGone(r.files, identity(r)).length === 0 && (!r.stream || r.stream.ended) && (!r.runId || ![...liveRunIds()].includes(r.runId));
  const settle = async (r: TrackedRun, ms: number) => {
    const end = Date.now() + ms;
    while (!over(r) && Date.now() < end) await sleep(25);
    return over(r);
  };
  return {
    track(files: ScriptFiles): TrackedRun { const r: TrackedRun = { files }; live.add(r); all.add(r); return r; },
    /** The runs not yet stopped, in the order they were tracked. */
    get live(): TrackedRun[] { return [...live]; },
    /** Recorded processes of any run this guard ever tracked not proven gone: fixtures stay while this is not empty. */
    leftovers: (): number[] => [...all].flatMap((r) => notGone(r.files, identity(r))),
    async stop(graceMs = 10_000): Promise<void> {
      const problems: string[] = [];
      for (const r of [...live]) {
        live.delete(r);
        if (existsSync(dirname(r.files.hold))) writeFileSync(r.files.hold, "teardown");
        await r.stream?.cancel();
        if (await settle(r, graceMs)) continue;
        const { killed, unproven } = killRecorded(r.files, identity(r));
        const ended = await settle(r, 5_000);
        problems.push(`run ${r.runId ?? "(not started)"} of ${r.files.script} was still going after ${graceMs} ms` +
          (killed.length ? `; sent SIGKILL to its own ${killed.join(", ")}` : "") +
          (unproven.length ? `; did not signal ${unproven.join(", ")}: identity not proven` : "") +
          (ended ? "" : `; still not over: ${notGone(r.files, identity(r)).join(", ") || "its run or stream"}`));
      }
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
