// @vitest-environment node
// Lane 8: the process identity rules that guard every teardown signal, proven on a synthetic system. No real process is
// started, probed or signalled here: every OS read (/proc, signal 0, each ps call) goes to a stand-in that answers from
// a table, and process.kill itself throws if anything reaches it. Linux and macOS read the OS differently (/proc
// against ps), so every record rule runs on both.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  isPid, PS_MAX_BUFFER, PS_TIMEOUT_MS, psOptions, psWith, recordOf, startOf, startSource, startValue, type IdentitySystem, type PsOptions,
} from "./fake-cli/lane8-identity.mjs";
import {
  agentIdentity, argvOf, bounded, hookBudget, killRecorded, notGone, parentOf, recordedProcesses, runGuard, runMarker, running, scriptedCli,
  STOP_AFTER_KILL_MS, STOP_GRACE_MS, STOP_SLACK_MS, stopBudget, writeScript, type ProcessIdentity, type ScriptFiles,
} from "./harness";

// Made by the suite's own hook, so a run that filters out every test here leaves no directory behind.
let dir = "";
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "stash-lane8-identity-")); });
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

let kill: MockInstance<typeof process.kill>;
beforeEach(() => {
  kill = vi.spyOn(process, "kill").mockImplementation(() => { throw new Error("a synthetic identity test reached process.kill"); });
});
afterEach(() => {
  expect(kill).not.toHaveBeenCalled();
  kill.mockRestore();
});

// The synthetic machine: this test process is TEST (started at 1000 ticks), the CLI it started is CLI (at 5000), and
// the CLI's MCP server is MCP (at 5007).
const TEST = 4242, CLI = 42, MCP = 43, BYSTANDER = 44;
const CLI_FILE = "/synthetic/lane8-claude.mjs", MCP_FILE = "/synthetic/packages/agent/bin/stash-mcp.mjs", RUN = "run-synthetic-1";
const ID: ProcessIdentity = { cli: { file: CLI_FILE, marker: runMarker(RUN), parent: TEST }, mcp: { file: MCP_FILE, parent: "cli" } };

type Platform = "linux" | "darwin";
type PsKind = "stat" | "lstart" | "command" | "ppid";
interface FakeProc { ppid: number; ticks: number; argv: string[]; state?: string }
const LSTART = (ticks: number) => `Sat Dec 19 23:${String(Math.floor(ticks / 60) % 60).padStart(2, "0")}:${String(ticks % 60).padStart(2, "0")} 2026`;
/** The start text this machine reads for `p`, as a record holds it. */
const startText = (platform: Platform, p: FakeProc) => (platform === "linux" ? `linux:${p.ticks}` : `ps:${LSTART(p.ticks)}`);
const kindOf = (args: string[]): PsKind =>
  args.includes("stat=") ? "stat" : args.includes("lstart=") ? "lstart" : args.includes("command=") ? "command" : "ppid";

/**
 * A synthetic OS with these processes. Linux answers from a /proc table (the command name holds a space and a ")" so
 * the stat parser has to find the last one); macOS answers every read from ps, run through the real bounded runner
 * (psWith) over a stand-in for execFileSync that records each call with its options. `psFail` makes one kind of ps
 * call throw, or answer, as given. `probeError` makes signal 0 throw that code for a pid.
 */
function fakeSystem(platform: Platform, procs: Map<number, FakeProc>, opts: { psFail?: Partial<Record<PsKind, () => unknown>>; probeError?: Map<number, string> } = {}) {
  const probes: number[] = [], kills: [number, string][] = [], execs: { file: string; args: string[]; options: PsOptions }[] = [];
  const exec = (file: string, args: string[], options: PsOptions): unknown => {
    execs.push({ file, args, options });
    const kind = kindOf(args), fail = opts.psFail?.[kind];
    if (fail) return fail();
    const p = procs.get(Number(args[args.indexOf("-p") + 1]));
    if (!p) throw Object.assign(new Error("Command failed: ps"), { status: 1 });
    return { stat: `${p.state ?? "S"}s\n`, lstart: ` ${LSTART(p.ticks)}\n`, command: `${p.argv.join(" ")}\n`, ppid: `  ${p.ppid}\n` }[kind];
  };
  const sys: IdentitySystem = {
    platform,
    self: TEST,
    readProc(pid, file) {
      const p = platform === "linux" ? procs.get(pid) : undefined;
      if (!p) return null;
      return file === "cmdline" ? `${p.argv.join("\0")}\0` : `${pid} (lane8 (fake)) ${p.state ?? "S"} ${p.ppid} ${Array(17).fill("0").join(" ")} ${p.ticks} 0 0 0\n`;
    },
    ps: psWith(exec),
    probe(pid) {
      probes.push(pid);
      const code = opts.probeError?.get(pid);
      if (code) throw Object.assign(new Error(code), { code });
      if (!procs.has(pid)) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    },
    kill(pid, signal) { kills.push([pid, signal]); procs.delete(pid); },
  };
  return { sys, probes, kills, execs };
}
/** CLI and MCP exactly as an agent run starts them, plus one bystander running the very same files under another run. */
const machine = () => new Map<number, FakeProc>([
  [TEST, { ppid: 1, ticks: 1000, argv: ["node", "vitest"] }],
  [CLI, { ppid: TEST, ticks: 5000, argv: ["node", CLI_FILE, "--mcp-config", `{"mcpServers":{"stash":{"env":{"STASH_AGENT_RUN":"${RUN}"}}}}`] }],
  [MCP, { ppid: CLI, ticks: 5007, argv: ["node", MCP_FILE] }],
  [BYSTANDER, { ppid: TEST, ticks: 5010, argv: ["node", CLI_FILE, "--mcp-config", `{"mcpServers":{"stash":{"env":{"STASH_AGENT_RUN":"run-other"}}}}`] }],
]);

let n = 0;
/** A records file holding exactly `records` (an object, or raw text when a string is given). */
function recordsFile(records: unknown): ScriptFiles {
  const { files } = writeScript(dir, `identity-${++n}`, { calls: [] });
  writeFileSync(files.pids, typeof records === "string" ? records : JSON.stringify(records));
  return files;
}
const states = (files: ScriptFiles, sys: IdentitySystem) => recordedProcesses(files, ID, sys).map((p) => [p.role, p.state]);

describe.each(["linux", "darwin"] as const)("records are checked before anything is compared (%s)", (platform) => {
  const valid = (procs: Map<number, FakeProc>) => ({
    cli: { pid: CLI, start: startText(platform, procs.get(CLI)!), run: RUN },
    mcp: { pid: MCP, start: startText(platform, procs.get(MCP)!) },
  });

  it("proves a run's own CLI and MCP server and signals them, the MCP server first", () => {
    const procs = machine(), { sys, kills } = fakeSystem(platform, procs);
    const files = recordsFile(valid(procs));
    expect(states(files, sys)).toEqual([["cli", "ours"], ["mcp", "ours"]]);
    expect(notGone(files, ID, sys)).toEqual([CLI, MCP]);
    expect(killRecorded(files, ID, sys)).toEqual({ killed: [MCP, CLI], unproven: [] });
    expect(kills).toEqual([[MCP, "SIGKILL"], [CLI, "SIGKILL"]]);
    expect(states(files, sys)).toEqual([["cli", "gone"], ["mcp", "gone"]]);
  });

  // The rest of each of these records is exactly the valid one: the start time alone makes it unprovable.
  const badStarts: [string, Record<string, unknown>][] = [
    ["omitted", {}], ["null", { start: null }], ["empty", { start: "" }], ["a number", { start: 5000 }], ["an object", { start: { ticks: 5000 } }],
    ["without its source", { start: "5000" }], ["a bare prefix", { start: "linux:" }], ["a bare ps prefix", { start: "ps:" }],
    ["malformed ticks", { start: "linux:50x0" }], ["padded", { start: "ps: Sat Dec 19 23:01:23 2026" }],
    // Corrupt or ambiguous spellings of each source: never a different time from that source, so never "gone".
    ["ticks with leading zeros", { start: "linux:0005000" }], ["ticks with one leading zero", { start: "linux:05000" }],
    ["signed ticks", { start: "linux:+5000" }], ["ticks in exponent form", { start: "linux:5e3" }], ["ticks with a trailing space", { start: "linux:5000 " }],
    ["broken ps text", { start: "ps:broken" }], ["ps text without its year", { start: "ps:Sat Dec 19 23:23:20" }],
    ["ps text with a word after it", { start: "ps:Sat Dec 19 23:23:20 2026 x" }], ["ps text with a zero-padded day", { start: "ps:Sat Dec 05 23:23:20 2026" }],
    ["ps text with an unpadded day", { start: "ps:Sat Dec 5 23:23:20 2026" }], ["ps text with hour 24", { start: "ps:Sat Dec 19 24:23:20 2026" }],
    ["ps text in lower case", { start: "ps:sat dec 19 23:23:20 2026" }], ["ps text with a doubled space", { start: "ps:Sat  Dec 19 23:23:20 2026" }],
  ];
  it.each(badStarts)("a live pid whose record's start is %s is unknown: never signalled, never counted as gone", (_, start) => {
    const procs = machine(), { sys, kills } = fakeSystem(platform, procs);
    const { cli } = valid(procs), rec = { pid: cli.pid, run: cli.run, ...start };
    const files = recordsFile({ cli: rec, mcp: { ...valid(procs).mcp } });
    expect(states(files, sys)).toEqual([["cli", "unknown"], ["mcp", "unknown"]]);
    expect(notGone(files, ID, sys)).toEqual([CLI, MCP]);
    expect(killRecorded(files, ID, sys)).toEqual({ killed: [], unproven: [MCP, CLI] });
    expect(kills).toEqual([]);
  });

  it.each(badStarts)("the same record whose pid no process holds is gone (%s)", (_, start) => {
    const procs = machine(), { sys, kills } = fakeSystem(platform, procs);
    const files = recordsFile({ cli: { pid: CLI, ...start } });
    procs.delete(CLI);
    expect(states(files, sys)).toEqual([["cli", "gone"]]);
    expect(notGone(files, ID, sys)).toEqual([]);
    expect(killRecorded(files, ID, sys)).toEqual({ killed: [], unproven: [] });
    expect(kills).toEqual([]);
  });

  // The live CLI keeps its real start (5000 ticks); only the record is wrong, in the source this system reads:
  // malformed, impossible (Feb 31, a weekday the date was not, ticks past the 64-bit counter) or outside the only
  // window a reused pid's earlier process can have started in (after this test began, before the live process).
  it.each(platform === "darwin"
    ? ["ps:broken", "ps:Sat Dec 019 23:23:20 2026", "ps:Sat Feb 31 23:23:20 2026", "ps:Sun Feb 29 23:23:20 2026", "ps:Mon Dec 19 23:23:20 2026",
      "ps:Sat Dec 19 23:59:59 2026", "ps:Thu Jan  1 00:00:00 1970", `ps:${LSTART(999)}`]
    : ["linux:0005000", "linux:05000", "linux:18446744073709551616", "linux:99999999999999999999", "linux:18446744073709551615", "linux:9000", "linux:999"])(
    "a record whose start is %s, in this system's own source, stops teardown closed: never gone, never signalled",
    async (start) => {
      const procs = machine(), { sys, kills } = fakeSystem(platform, procs);
      const files = recordsFile({ cli: { ...valid(procs).cli, start } });
      expect(states(files, sys)).toEqual([["cli", "unknown"]]);
      const guard = runGuard(() => [], () => ID, sys);
      guard.track(files, () => undefined);
      await expect(guard.stop(0, 0)).rejects.toThrow(`did not signal ${CLI}: identity not proven`);
      expect([guard.leftovers(), kills, procs.has(CLI)]).toEqual([[CLI], [], true]);
    },
  );

  it("a start time from the other platform's source is unknown, not gone", () => {
    const procs = machine(), { sys } = fakeSystem(platform, procs);
    const other = platform === "linux" ? `ps:${LSTART(5000)}` : "linux:5000";
    expect(states(recordsFile({ cli: { pid: CLI, start: other } }), sys)).toEqual([["cli", "unknown"]]);
  });

  it.each([
    ["0 (this process group)", 0], ["-1 (every process)", -1], ["a negative group", -CLI], ["a string", String(CLI)], ["a fraction", CLI + 0.5],
    ["null", null], ["past the safe integers", 2 ** 53], ["missing", undefined],
  ])("a record whose pid is %s is unknown and nothing is probed or signalled for it", (_, pid) => {
    const procs = machine(), { sys, probes, kills } = fakeSystem(platform, procs);
    const rec = { pid, start: startText(platform, procs.get(CLI)!) };
    const files = recordsFile({ cli: rec });
    expect(states(files, sys)).toEqual([["cli", "unknown"]]);
    expect(notGone(files, ID, sys)).toEqual([`cli record ${JSON.stringify(rec)}`]);
    expect(killRecorded(files, ID, sys).killed).toEqual([]);
    expect([probes, kills]).toEqual([[], []]);
  });

  it.each([["a number", 42], ["a string", "42"], ["null", null], ["an array", [CLI, 5000]]])("a record that is %s is unknown", (_, rec) => {
    const { sys, probes } = fakeSystem(platform, machine());
    expect(states(recordsFile({ cli: rec }), sys)).toEqual([["cli", "unknown"]]);
    expect(probes).toEqual([]);
  });

  // Only `{cli}` or `{cli, mcp}` is what a CLI writes. Each other shape of an existing file hides what it may name, so
  // it is one entry that cannot be proven: never "nothing recorded", never a clean stop, while the CLI and its server
  // still run. (`live` below is the run's real CLI record, `exited` one of a CLI that is gone.)
  const shapes = (procs: Map<number, FakeProc>): [string, unknown][] => {
    const { cli, mcp } = valid(procs), exited = { pid: 4_000_000, start: startText(platform, procs.get(CLI)!), run: RUN };
    return [
      ["not JSON", "{\"cli\":"], ["empty", ""], ["an array", "[42]"], ["null", "null"], ["a number", "42"], ["a string", "\"cli\""],
      ["an empty object", {}], ["a bare process record", cli], ["a bare record of the server", mcp],
      ["a misspelled cli key", { clii: cli, mcp }], ["a cli key in another case", { CLI: cli, mcp }], ["a server without its CLI", { mcp }],
      ["an exited CLI beside a misspelled server key", { cli: exited, mpc: mcp }], ["an extra key", { cli, mcp, note: "x" }],
      ["a records list", { records: [cli, mcp] }], ["a __proto__ key", `{"cli":${JSON.stringify(cli)},"__proto__":${JSON.stringify(mcp)}}`],
      // JSON.parse keeps only the last of two equal keys, so a live process named first would vanish before any check.
      ["two cli keys, the last of an exited CLI", `{"cli":${JSON.stringify(cli)},"cli":${JSON.stringify(exited)}}`],
      ["two mcp keys, the last of an exited process", `{"cli":${JSON.stringify(cli)},"mcp":${JSON.stringify(mcp)},"mcp":${JSON.stringify({ ...exited, run: undefined })}}`],
      // Not the compact form a CLI writes, whatever it holds.
      ["indented", JSON.stringify({ cli, mcp }, null, 2)], ["followed by a newline", `${JSON.stringify({ cli, mcp })}\n`],
      ["a key spelled with an escape", `{"\\u0063li":${JSON.stringify(cli)},"mcp":${JSON.stringify(mcp)}}`],
    ];
  };
  it.each(shapes(machine()).map(([name]) => name))("a records file that is %s is one unprovable entry: no probe, no signal, no clean stop", async (name) => {
    const procs = machine(), { sys, probes, kills } = fakeSystem(platform, procs);
    const files = recordsFile(shapes(procs).find(([n]) => n === name)![1]);
    const entry = `malformed records ${files.pids}`;
    expect(states(files, sys)).toEqual([["file", "unknown"]]);
    expect(notGone(files, ID, sys)).toEqual([entry]);
    expect(killRecorded(files, ID, sys)).toEqual({ killed: [], unproven: [entry] });
    const guard = runGuard(() => [], () => ID, sys);
    guard.track(files, () => undefined);
    await expect(guard.stop(0, 0)).rejects.toThrow(`did not signal ${entry}: identity not proven`);
    expect([guard.leftovers(), probes, kills, procs.has(CLI) && procs.has(MCP)]).toEqual([[entry], [], [], true]);
  });

  it("duplicate keys never hide a live process: the first of two cli records is live, the last is gone", async () => {
    // The review's case: live 42 named first, absent 43 last. Read as {cli: 43}, only 43 was probed and stop succeeded.
    const procs = machine(), { sys, probes, kills } = fakeSystem(platform, procs);
    procs.delete(MCP);
    const live = { pid: CLI, start: startText(platform, procs.get(CLI)!) }, absent = { pid: MCP, start: startText(platform, { ppid: CLI, ticks: 5010, argv: [] }) };
    const files = recordsFile(`{"cli":${JSON.stringify(live)},"cli":${JSON.stringify(absent)}}`);
    const entry = `malformed records ${files.pids}`;
    expect(states(files, sys)).toEqual([["file", "unknown"]]);
    const guard = runGuard(() => [], () => ID, sys);
    guard.track(files, () => undefined);
    await expect(guard.stop(0, 0)).rejects.toThrow(`did not signal ${entry}: identity not proven`);
    expect([guard.leftovers(), probes, kills, procs.has(CLI)]).toEqual([[entry], [], [], true]);
  });

  it("the shapes a CLI writes, {cli} and {cli, mcp}, are read as records", () => {
    const procs = machine(), { sys } = fakeSystem(platform, procs), { cli, mcp } = valid(procs);
    expect(states(recordsFile({ cli }), sys)).toEqual([["cli", "ours"]]);
    expect(states(recordsFile({ mcp, cli }), sys)).toEqual([["cli", "ours"], ["mcp", "ours"]]);
  });

  it("no records file yet is nothing recorded", () => {
    const { sys } = fakeSystem(platform, machine());
    const { files } = writeScript(dir, `identity-${++n}`, { calls: [] });
    expect([recordedProcesses(files, ID, sys), notGone(files, ID, sys)]).toEqual([[], []]);
  });

  it("a reused pid (same pid, another start time from the same source) is gone, whatever it runs", () => {
    const procs = machine(), { sys, kills } = fakeSystem(platform, procs);
    const files = recordsFile(valid(procs));
    // Both start times are in the source's exact form: only then do two different strings mean two different starts.
    expect(startSource(valid(procs).cli.start)).toBe(platform === "linux" ? "linux" : "ps");
    procs.set(CLI, { ...procs.get(CLI)!, ticks: 9000 });
    procs.set(MCP, { ...procs.get(MCP)!, ticks: 9001 });
    expect(states(files, sys)).toEqual([["cli", "gone"], ["mcp", "gone"]]);
    expect(killRecorded(files, ID, sys)).toEqual({ killed: [], unproven: [] });
    expect(kills).toEqual([]);
    // From the very tick this test process started, an earlier process can be the one a record names.
    const atTestStart = recordsFile({ cli: { ...valid(machine()).cli, start: startText(platform, procs.get(TEST)!) } });
    expect(states(atTestStart, sys)).toEqual([["cli", "gone"]]);
  });

  it("a differing start proves nothing while this test process's own start cannot be read", () => {
    const procs = machine(), { sys, kills } = fakeSystem(platform, procs);
    const files = recordsFile(valid(procs));
    procs.set(CLI, { ...procs.get(CLI)!, ticks: 9000 });
    procs.delete(TEST);
    expect(states(files, sys)).toEqual([["cli", "unknown"], ["mcp", "unknown"]]);
    expect(killRecorded(files, ID, sys)).toEqual({ killed: [], unproven: [MCP, CLI] });
    expect(kills).toEqual([]);
  });

  it("a matching start time is not enough: file, run marker and parent must match too", () => {
    const procs = machine(), { sys } = fakeSystem(platform, procs), rec = valid(procs);
    const at = (pid: number) => ({ pid, start: startText(platform, procs.get(pid)!) });
    // Another run's CLI running the same file: its run marker differs.
    expect(states(recordsFile({ cli: at(BYSTANDER) }), sys)).toEqual([["cli", "unknown"]]);
    // The run's id is not known yet: the CLI cannot be proven.
    const noRun = { ...ID, cli: { ...ID.cli, marker: null } };
    expect(recordedProcesses(recordsFile(rec), noRun, sys).map((p) => p.state)).toEqual(["unknown", "unknown"]);
    // Another file.
    const otherFile = { ...ID, cli: { ...ID.cli, file: "/synthetic/other-cli.mjs" } };
    expect(recordedProcesses(recordsFile(rec), otherFile, sys).map((p) => p.state)).toEqual(["unknown", "unknown"]);
    // Another parent for the CLI.
    const otherParent = { ...ID, cli: { ...ID.cli, parent: TEST + 1 } };
    expect(recordedProcesses(recordsFile(rec), otherParent, sys).map((p) => p.state)).toEqual(["unknown", "unknown"]);
    // An MCP server whose parent is not the proven CLI.
    procs.set(MCP, { ...procs.get(MCP)!, ppid: BYSTANDER });
    expect(states(recordsFile(rec), sys)).toEqual([["cli", "ours"], ["mcp", "unknown"]]);
    // An MCP record without a CLI record is not a shape any CLI writes.
    procs.set(MCP, { ...procs.get(MCP)!, ppid: CLI });
    expect(states(recordsFile({ mcp: rec.mcp }), sys)).toEqual([["file", "unknown"]]);
  });

  it("an exited, unreaped process (a zombie) is gone and is not signalled", () => {
    const procs = machine(), { sys, kills } = fakeSystem(platform, procs);
    const files = recordsFile(valid(procs));
    procs.set(MCP, { ...procs.get(MCP)!, state: "Z" });
    expect(states(files, sys)).toEqual([["cli", "ours"], ["mcp", "gone"]]);
    expect(killRecorded(files, ID, sys)).toEqual({ killed: [CLI], unproven: [] });
    expect(kills).toEqual([[CLI, "SIGKILL"]]);
  });

  it("only ESRCH reads as not running: any other answer to signal 0 is a running process", () => {
    const procs = machine();
    const { sys } = fakeSystem(platform, procs, { probeError: new Map([[CLI, "EPERM"], [MCP, "EINVAL"]]) });
    expect([running(CLI, sys), running(MCP, sys), running(BYSTANDER + 100, sys)]).toEqual([true, true, false]);
    // Not even a probe for a pid that is not one process.
    for (const pid of [0, -1, 1.5, Number.NaN]) expect(running(pid, sys)).toBe(true);
  });
});

describe("ps is bounded", () => {
  it("runs every ps call with a timeout, an output limit and SIGKILL, in the C locale and UTC", () => {
    const options = psOptions();
    expect(options).toMatchObject({
      encoding: "utf8", timeout: PS_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: PS_MAX_BUFFER, stdio: ["ignore", "pipe", "ignore"],
      env: expect.objectContaining({ LC_ALL: "C", TZ: "UTC" }),
    });
    expect(PS_TIMEOUT_MS).toBeGreaterThan(0);
    expect(PS_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
    expect(PS_MAX_BUFFER).toBeGreaterThan(0);
    const calls: unknown[][] = [];
    expect(psWith((...a) => { calls.push(a); return "  Sat Dec 19 23:01:23 2026\n"; })(["-o", "lstart=", "-p", "42"])).toBe("Sat Dec 19 23:01:23 2026");
    expect(calls).toEqual([["ps", ["-o", "lstart=", "-p", "42"], psOptions()]]);
  });

  it.each([
    ["a timeout", () => { throw Object.assign(new Error("spawnSync ps ETIMEDOUT"), { code: "ETIMEDOUT", signal: "SIGKILL" }); }],
    ["too much output", () => { throw Object.assign(new Error("spawnSync ps ENOBUFS"), { code: "ENOBUFS" }); }],
    ["a failed ps", () => { throw Object.assign(new Error("Command failed: ps"), { status: 1 }); }],
    ["no output", () => " \n"],
  ])("reads %s as null", (_, exec) => {
    expect(psWith(exec)(["-o", "ppid=", "-p", "42"])).toBeNull();
  });

  it("sends all four macOS reads (stat, lstart, command, ppid) through the bounded runner", () => {
    const procs = machine(), { sys, execs } = fakeSystem("darwin", procs);
    expect(states(recordsFile({ cli: recordOf(CLI, sys), mcp: recordOf(MCP, sys) }), sys)).toEqual([["cli", "ours"], ["mcp", "ours"]]);
    expect(new Set(execs.map((e) => kindOf(e.args)))).toEqual(new Set(["stat", "lstart", "command", "ppid"]));
    for (const e of execs) expect([e.file, e.options]).toEqual(["ps", psOptions()]);
    expect([argvOf(CLI, sys)?.[1], parentOf(MCP, sys), startOf(MCP, sys)]).toEqual([CLI_FILE, CLI, `ps:${LSTART(5007)}`]);
  });

  it.each(["lstart", "command", "ppid"] as const)("a %s read that times out on macOS leaves the process unknown and unsignalled", (kind) => {
    const procs = machine(), files = recordsFile({ cli: recordOf(CLI, fakeSystem("darwin", procs).sys) });
    const timeout = () => { throw Object.assign(new Error("spawnSync ps ETIMEDOUT"), { code: "ETIMEDOUT" }); };
    const { sys, kills, execs } = fakeSystem("darwin", procs, { psFail: { [kind]: timeout } });
    expect(states(files, sys)).toEqual([["cli", "unknown"]]);
    expect(killRecorded(files, ID, sys)).toEqual({ killed: [], unproven: [CLI] });
    expect(kills).toEqual([]);
    expect(execs.some((e) => kindOf(e.args) === kind)).toBe(true);
  });

  it("a state read that times out on macOS never makes a process gone (it is read as running)", () => {
    const procs = machine(), files = recordsFile({ cli: recordOf(CLI, fakeSystem("darwin", procs).sys) });
    const timeout = () => { throw Object.assign(new Error("spawnSync ps ETIMEDOUT"), { code: "ETIMEDOUT" }); };
    procs.set(CLI, { ...procs.get(CLI)!, state: "Z" });
    const { sys } = fakeSystem("darwin", procs, { psFail: { stat: timeout } });
    expect(running(CLI, sys)).toBe(true);
    expect(notGone(files, ID, sys)).toEqual([CLI]);
  });

  it("a start time that cannot be read is null, so the record proves nothing later", () => {
    const procs = machine();
    const { sys } = fakeSystem("darwin", procs, { psFail: { lstart: () => { throw Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }); } } });
    expect(recordOf(CLI, sys)).toEqual({ pid: CLI, start: null });
    expect(startOf(CLI, fakeSystem("linux", new Map()).sys)).toBeNull();
    expect([startSource(`ps:${LSTART(1)}`), startSource("linux:12"), startSource(null), startSource(undefined)]).toEqual(["ps", "linux", null, null]);
    // The exact forms: ticks as the kernel writes them, and lstart's C-locale text with a space-padded day.
    expect(["linux:0", "linux:5000", "ps:Sat Dec  5 09:01:02 2026", "ps:Thu Dec 31 23:59:59 2026"].map(startSource)).toEqual(["linux", "linux", "ps", "ps"]);
    // And only times that can be: the 64-bit tick counter's last value but not one past it; a leap day only in a leap
    // year; no 31st of a 30-day month; the weekday that date fell on; no year before 1970.
    expect(["linux:18446744073709551615", "linux:18446744073709551616", "ps:Thu Feb 29 12:00:00 2024", "ps:Sun Mar  1 12:00:00 2026",
      "ps:Sun Feb 29 12:00:00 2026", "ps:Thu Apr 31 12:00:00 2026", "ps:Fri Dec 19 23:23:20 2026", "ps:Thu Jan  1 00:00:00 1970", "ps:Wed Dec 31 23:59:59 1969",
    ].map(startSource)).toEqual(["linux", null, "ps", "ps", null, null, null, "ps", null]);
    expect([startValue("linux:5000"), startValue("ps:Thu Jan  1 00:00:01 1970"), startValue("linux:5e3")]).toEqual([BigInt(5000), BigInt(1), null]);
  });

  it("a start the system itself reads in no exact form is null, so a valid record of it proves nothing", () => {
    const procs = machine(), files = recordsFile({ cli: recordOf(CLI, fakeSystem("darwin", procs).sys) });
    for (const text of ["broken", "Sat Dec 05 09:01:02 2026", "Sat Dec 5 09:01:02 2026", "Sat Feb 31 23:23:20 2026", "Fri Dec 19 23:23:20 2026"]) {
      const { sys, kills } = fakeSystem("darwin", procs, { psFail: { lstart: () => `${text}\n` } });
      expect(startOf(CLI, sys)).toBeNull();
      expect(states(files, sys)).toEqual([["cli", "unknown"]]);
      expect(killRecorded(files, ID, sys)).toEqual({ killed: [], unproven: [CLI] });
      expect(kills).toEqual([]);
    }
    const { sys } = fakeSystem("linux", procs);
    const zeros = { ...sys, readProc: (pid: number, file: "stat" | "cmdline") => (file === "stat" ? `${pid} (x) S ${TEST} ${Array(17).fill("0").join(" ")} 0005000 0\n` : sys.readProc(pid, file)) };
    expect(startOf(CLI, zeros)).toBeNull();
    expect([isPid(1), isPid(0), isPid(-3), isPid("1"), isPid(1.5)]).toEqual([true, false, false, false, false]);
  });

  it("no lane 8 helper calls a child process except through the bounded ps runner", () => {
    const here = (f: string) => readFileSync(fileURLToPath(new URL(f, import.meta.url)), "utf8");
    const identity = here("./fake-cli/lane8-identity.mjs"), harness = here("./harness.ts");
    // Calls of a child-process function (not methods such as a RegExp's exec): only psWith's call of its own runner.
    expect(identity.match(/(?<![.\w])(?:execFileSync|execSync|spawnSync|spawn|exec|execFile)\s*\(/g)).toEqual(["exec("]);
    expect(identity).toContain("ps: psWith(execFileSync)");
    expect(harness).not.toMatch(/node:child_process|\bexecFileSync\b|\bspawnSync\b/);
  });
});

describe("teardown fails closed", () => {
  it("never signals a live pid whose record has no start time, and says so", async () => {
    const procs = machine(), { sys, kills } = fakeSystem("linux", procs);
    const files = recordsFile({ cli: { pid: CLI, run: RUN }, mcp: { pid: MCP, start: null } });
    const guard = runGuard(() => [], () => ID, sys);
    guard.track(files, () => undefined);
    await expect(guard.stop(50, 50)).rejects.toThrow(`did not signal ${MCP}, ${CLI}: identity not proven`);
    expect(guard.leftovers()).toEqual([CLI, MCP]);
    expect(kills).toEqual([]);
  });

  it("signals only processes proven ours, then reports the forced stop", async () => {
    const procs = machine(), { sys, kills } = fakeSystem("linux", procs);
    const files = recordsFile({ cli: recordOf(CLI, sys), mcp: recordOf(MCP, sys) });
    const guard = runGuard(() => [], () => ID, sys);
    guard.track(files, () => undefined);
    await expect(guard.stop(50, 1_000)).rejects.toThrow(`sent SIGKILL to its own ${MCP}, ${CLI}`);
    expect(kills).toEqual([[MCP, "SIGKILL"], [CLI, "SIGKILL"]]);
    expect([guard.leftovers(), procs.has(BYSTANDER)]).toEqual([[], true]);
  });

  it("never retires a run whose start has not settled, and takes it up again once its records appear", async () => {
    const procs = machine(), { sys, kills } = fakeSystem("linux", procs);
    const { files } = writeScript(dir, `identity-${++n}`, { calls: [] });
    const guard = runGuard(() => [], () => ID, sys);
    let answer!: (v: string) => void;
    const { run, started } = guard.track(files, () => new Promise<string>((r) => { answer = r; }));
    // Stopped while its request is still out and before its CLI recorded anything: not over, so it stays tracked.
    await expect(guard.stop(0, 0)).rejects.toThrow("still not over, so still tracked: its start has not settled");
    expect([guard.live, guard.leftovers(), run.startSettled]).toEqual([[run], [`run of ${files.script}: its start has not settled`], false]);
    // Its CLI and MCP server record themselves (live), and its request answers.
    writeFileSync(files.pids, JSON.stringify({ cli: { ...recordOf(CLI, sys), run: RUN }, mcp: recordOf(MCP, sys) }));
    answer("started");
    expect(await started).toBe("started");
    expect([run.startSettled, guard.leftovers()]).toEqual([true, [CLI, MCP]]);
    // The next stop takes it up: both proven ours and signalled, the server first; then it is over and let go.
    await expect(guard.stop(0, 1_000)).rejects.toThrow(`sent SIGKILL to its own ${MCP}, ${CLI}`);
    expect(kills).toEqual([[MCP, "SIGKILL"], [CLI, "SIGKILL"]]);
    expect([guard.live, guard.leftovers()]).toEqual([[], []]);
  });

  it("does not retire a run whose id is not known while a live run that no other tracked run claims may be its own", async () => {
    const { sys } = fakeSystem("linux", machine());
    const liveIds = new Set(["run-a", "run-x"]);
    const guard = runGuard(() => liveIds, () => ID, sys);
    const a = guard.track(writeScript(dir, `identity-${++n}`, { calls: [] }).files, () => undefined).run;
    a.runId = "run-a";
    const b = guard.track(writeScript(dir, `identity-${++n}`, { calls: [] }).files, () => undefined).run;
    await expect(guard.stop(0, 0)).rejects.toThrow(/its run run-a is live.*\|.*live run run-x may be its own/s);
    expect(guard.live).toEqual([a, b]);
    // run-x ends; run-a is a's, so b is over and let go, while a is not.
    liveIds.delete("run-x");
    await expect(guard.stop(0, 0)).rejects.toThrow("its run run-a is live");
    expect(guard.live).toEqual([a]);
    liveIds.delete("run-a");
    await guard.stop(0, 0);
    expect([guard.live, guard.leftovers()]).toEqual([[], []]);
  });

  it("ends a run whose request answered with a response nobody reads through that response's body", async () => {
    const { sys } = fakeSystem("linux", machine());
    const liveIds = new Set(["run-r"]);
    let cancelled = 0;
    const response = new Response(new ReadableStream({ cancel() { cancelled += 1; liveIds.delete("run-r"); } }));
    const guard = runGuard(() => liveIds, () => ID, sys);
    const { started } = guard.track(writeScript(dir, `identity-${++n}`, { calls: [] }).files, async () => response);
    expect(await started).toBe(response);
    await guard.stop(0, 0);
    expect([cancelled, guard.live, guard.leftovers()]).toEqual([1, [], []]);
  });

  it("a start that failed, thrown or rejected, with nothing recorded and nothing live, is over", async () => {
    const { sys } = fakeSystem("linux", machine());
    const guard = runGuard(() => [], () => ID, sys);
    const thrown = guard.track(writeScript(dir, `identity-${++n}`, { calls: [] }).files, () => { throw new Error("refused at once"); });
    const rejected = guard.track(writeScript(dir, `identity-${++n}`, { calls: [] }).files, () => Promise.reject(new Error("refused later")));
    await expect(thrown.started).rejects.toThrow("refused at once");
    await expect(rejected.started).rejects.toThrow("refused later");
    await guard.stop(0, 0);
    expect([guard.live, guard.leftovers()]).toEqual([[], []]);
  });

  it("ends every run within one shared budget: a start that never settles and a cancel that never returns cannot hold it", async () => {
    const { sys } = fakeSystem("linux", machine());
    const guard = runGuard(() => [], () => ID, sys);
    // The review's case: a request that never answers, with nothing recorded. Two of them, and a run whose stream's
    // cancel never returns: before, each took its own grace and after-kill waits in turn, and the last one never ended.
    const hung = [0, 1].map(() => guard.track(writeScript(dir, `identity-${++n}`, { calls: [] }).files, () => new Promise<never>(() => {})).run);
    const stuck = guard.track(writeScript(dir, `identity-${++n}`, { calls: [] }).files, () => undefined).run;
    stuck.stream = { cancel: () => new Promise<never>(() => {}), ended: false };
    const t0 = Date.now();
    const message = await guard.stop(400, 400).then(() => "", (e: Error) => e.message);
    const took = Date.now() - t0;
    expect(message.split(" | ")).toEqual([
      expect.stringContaining("still not over, so still tracked: its start has not settled"),
      expect.stringContaining("still not over, so still tracked: its start has not settled"),
      expect.stringContaining("still not over, so still tracked: its stream has not ended"),
    ]);
    // Node timers can fire a millisecond or so before Date.now() reaches their deadline, so the floor allows 5 ms.
    expect(took).toBeGreaterThanOrEqual(800 - 5);
    expect(took).toBeLessThan(800 + 700);
    expect(guard.live).toEqual([...hung, stuck]);
  });

  it("with its default waits a stop that cannot finish fails within stopBudget(), the budget every teardown hook allows", async () => {
    vi.useFakeTimers();
    try {
      const { sys } = fakeSystem("linux", machine());
      const guard = runGuard(() => [], () => ID, sys);
      guard.track(writeScript(dir, `identity-${++n}`, { calls: [] }).files, () => new Promise<never>(() => {}));
      let outcome: string | undefined;
      void guard.stop().then(() => { outcome = "stopped"; }, (e: Error) => { outcome = e.message; });
      await vi.advanceTimersByTimeAsync(STOP_GRACE_MS + STOP_AFTER_KILL_MS - 100);
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(200);
      expect(outcome).toContain("was still going after 10000 ms");
      expect(stopBudget()).toBe(STOP_GRACE_MS + STOP_AFTER_KILL_MS + STOP_SLACK_MS);
      expect(stopBudget()).toBeGreaterThan(10_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds a teardown step: a step that never settles fails after its budget instead of holding the hook", async () => {
    await expect(bounded("a hung step", 100, () => new Promise<never>(() => {}))).rejects.toThrow("a hung step took longer than 100 ms");
    await expect(bounded("a quick step", 1_000, async () => 7)).resolves.toBe(7);
    await expect(bounded("a failing step", 1_000, () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(hookBudget(stopBudget(), 5_000)).toBe(stopBudget() + 5_000 + STOP_SLACK_MS);
  });

  it("takes a recorded run id only when it is a non-empty string", () => {
    const marker = (cli: unknown) => agentIdentity(dir)({ files: recordsFile({ cli }) }).cli;
    expect(marker({ pid: CLI, start: "linux:1", run: RUN })).toEqual({ file: scriptedCli(dir), marker: runMarker(RUN), parent: process.pid });
    for (const run of ["", 5, null, undefined, { id: RUN }]) expect(marker({ pid: CLI, start: "linux:1", run }).marker).toBeNull();
    expect(marker("not a record").marker).toBeNull();
    expect(agentIdentity(dir)({ runId: "run-tracked", files: recordsFile({ cli: { run: RUN } }) }).cli.marker).toBe(runMarker("run-tracked"));
  });
});
