/**
 * Recovery of agent runs that a server stop interrupted.
 *
 * While a run is live, ./journal.ts keeps its progress on disk. On the next start (the first chat after it, or the
 * startup hook) every journal left by an earlier process is finished here, once that process is certainly gone (until
 * then it can still change the file, so nothing in it is read as final), and only once:
 *   1. the run's agent CLI, if it outlived the server, is stopped, so it cannot keep writing outside any receipt;
 *   2. the changes it recorded whose write committed (their commit mark is on the store) become its receipt, under an id
 *      derived from the run id, so it is never stored twice;
 *   3. its reply in its own conversation gets that receipt and a line saying the reply was cut off by the restart.
 * Nothing the agent did is run again, and recovery reads and writes only the run's own conversation. Journals belong to
 * the store database that wrote them: a server on another database in the same folder never touches them.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { fstatSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { agentChangeMarks, AgentStore, assertOutsideDataHome, clearAgentChangeMarks, defaultStorePath, getIdentityStore, getStore, ReceiptStore, setPendingAgentChanges } from "@stash/data";
import type { AgentReceipt, ChatEvent, ChatMessage } from "@stash/schema";
import { agentGlobals } from "../state";
import { record } from "../telemetry";
import {
  journalHeaderPending, listRunJournals, noteRecoveryAttempt, openRunJournal, readRunJournal, removeJournal, scanJournalEvidence, setJournalAside,
  type JournalChild, type JournalHeader, type JournalHeaderInput, type JournalState, type RunJournal,
} from "./journal";

export type { RunJournal } from "./journal";

/** The placeholder a live reply carries until the run ends; a reply that still has it at the end was cut off. */
export const INTERRUPTED_MESSAGE = "The reply was interrupted.";
export const RESTART_MESSAGE = "The reply was interrupted when Stash House restarted. The work it saved so far is kept.";
/**
 * Failed recovery attempts before a journal is set aside instead of retried on every start. Only failures that come
 * from the journal count; one on storage that may work later (storageTrouble) is retried without counting.
 */
export const MAX_RECOVERY_ATTEMPTS = 3;

type ErrorEvent = Extract<ChatEvent, { type: "error" }>;
type ReceiptEvent = Extract<ChatEvent, { type: "receipt" }>;
const BOOT = Symbol.for("stash.agent-boot");
const warn = (what: string) => console.warn(`[agent] ${what}`);

/** A random id for this server process. A journal written under another one belongs to an earlier process. */
export function bootId(): string {
  const g = globalThis as typeof globalThis & { [BOOT]?: string };
  return (g[BOOT] ??= randomBytes(16).toString("hex"));
}

/** Next to the store database and outside the read-only data home, like the run credential folder. */
export const journalRoot = (): string => assertOutsideDataHome(join(/*turbopackIgnore: true*/ dirname(defaultStorePath()), "agent-run-journal"), "agent run journal");
/**
 * This server's store database, as journals name it: its file name. The journal folder sits next to the database, so
 * the name tells the databases of one folder apart, and it still matches when the folder moves with its database.
 */
export const storeName = (): string => basename(defaultStorePath());

/** The run's one receipt id. The same run always gets the same id, so a receipt can be stored only once. */
export const receiptIdFor = (runId: string): string => `rc_${createHash("sha256").update(`stash.agent-receipt:${runId}`).digest("hex").slice(0, 32)}`;

export function receiptSummary(labels: readonly string[], changeCount: number): string {
  const unique = [...new Set(labels)];
  return (
    unique.length
      ? unique.slice(0, 4).join(", ") + (unique.length > 4 ? ` (+${unique.length - 4} more)` : "")
      : `${changeCount} workspace ${changeCount === 1 ? "change" : "changes"}`
  ).slice(0, 1000);
}

/**
 * Opens the run's journal. Null when it cannot be opened: the run still answers, but recordRunChange refuses its
 * changes, so routes do not commit writes that a crash would leave without a receipt.
 */
export function openJournalFor(run: Omit<JournalHeaderInput, "boot" | "pid" | "start" | "store">): RunJournal | null {
  try { return openRunJournal(journalRoot(), { ...run, boot: bootId(), pid: process.pid, start: ownStart(), store: storeName() }, warn); }
  catch { warn("run journal unavailable"); return null; }
}

const OWN_START = Symbol.for("stash.agent-own-start");
/** This process's start identity (processStartTime), read once: it cannot change while the process runs. */
function ownStart(): string | null {
  const g = globalThis as typeof globalThis & { [OWN_START]?: string };
  return (g[OWN_START] ??= processStartTime(process.pid) ?? undefined) ?? null;
}

const isErrorWith = (e: ChatEvent, message: string): e is ErrorEvent => e.type === "error" && e.code === "agent_error" && e.message === message;
/**
 * Every change an agent run recorded that is not (yet) in a stored receipt: the changes live runs hold, and every
 * change line in the journal folder, pending or set aside, retracted ones included. For the upload sweep, which must
 * keep the media they name. Journals of another store database in the folder are left out, and with a workspace id so
 * are journals of other workspaces (a journal whose header cannot be read counts for every workspace and database).
 * Throws when the journal folder cannot be read safely, and when a commit mark on the store (of that workspace, or of
 * any) has no change line to go with it, in a journal or a live run: that change committed, and what it names is
 * unknown (its line was cut off the file, the file was lost, or a person removed it without the run's marks). Either
 * way the sweep is skipped, set-aside journals included, until a person restores the file or clears the run's marks.
 */
export function pendingRunChanges(workspaceId?: string): Array<Record<string, unknown>> {
  // Marks first. A run writes a change's mark only after its whole line is in the journal, and clears its marks (with
  // its receipt) before its journal goes, so a mark read here whose line the reads below cannot find is a lost line,
  // never a run still in progress. Another process ending a run in between can only make this throw once, keeping
  // every upload for one pass.
  const marks = outstandingChangeMarksShim(workspaceId);
  const runs = [...agentGlobals().runs.values()].filter((run) => workspaceId === undefined || run.storeScope.workspaceId === workspaceId);
  const scanned = scanJournalEvidence(journalRoot(), workspaceId, storeName());
  const held = (runId: string, n: number) =>
    scanned.numbers.get(runId)?.has(n) === true || runs.some((run) => run.runId === runId && run.changeMeta?.some((m) => m.n === n));
  const lost = marks.find((m) => !held(m.runId, m.n));
  if (lost) throw new Error(`committed change ${lost.n} of agent run ${lost.runId} has no journal line: what it names is unknown`);
  return [...runs.flatMap((run) => run.changes ?? []), ...scanned.changes];
}

/**
 * LOCAL SHIM, until @stash/data exports `outstandingAgentChangeMarks(db, workspaceId?)` (asked for under "Needs
 * integrator" in PR #10): every commit mark no receipt has taken yet, of one workspace or of all, read on the store
 * database's own connection. None when the marks table was never made. Throws when the store cannot be read.
 */
function outstandingChangeMarksShim(workspaceId?: string): Array<{ runId: string; n: number }> {
  const db = getIdentityStore().db;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_change_marks'").get()) return [];
  const rows = workspaceId === undefined
    ? db.prepare("SELECT run_id, n FROM agent_change_marks ORDER BY run_id, n").all()
    : db.prepare("SELECT run_id, n FROM agent_change_marks WHERE workspace_id=? ORDER BY run_id, n").all(workspaceId);
  return rows.map((r) => ({ runId: String(r.run_id), n: Number(r.n) }));
}

/**
 * Tells the upload sweep and upload deletes about pendingRunChanges, so media that a recorded but not yet stored change
 * names is kept. ensureRunsRecovered calls it; call it (or ensureRunsRecovered) at server start, before serving.
 */
export function registerPendingRunChanges(): void {
  setPendingAgentChanges((workspaceId) => pendingRunChanges(workspaceId));
}

/** A reply that ended while its run was cut off: the run stopped before it could finish the reply. */
export const wasCutOff = (m: Pick<ChatMessage, "role" | "events">): boolean =>
  m.role === "assistant" && m.events.some((e) => isErrorWith(e, INTERRUPTED_MESSAGE) || isErrorWith(e, RESTART_MESSAGE));

/**
 * skipped: journals left alone (runs live here, runs of this process, journals of another store database, and the
 * waiting ones). waiting: journals a later pass in this process looks at again: runs of an earlier server that still
 * look live, files that could not be read just now or are still getting their header, and runs whose recovery failed
 * on storage that may work later (a full disk, a busy database).
 */
export interface RecoveryReport { recovered: string[]; skipped: string[]; waiting: string[]; failed: string[]; stopped: number }

/** How long after a pass that could not finish (see ensureRunsRecovered) a later chat may look again. */
export const RECOVERY_RECHECK_MS = 60_000;
/** How long a journal without a whole header line may still be getting one before it is set aside. */
export const HEADER_GRACE_MS = 60_000;

/**
 * Recovers the runs earlier server processes left: at server start (the startup hook), else at the first chat. A pass
 * that could not finish, because the journal folder was unusable or an earlier server's run still looked live, is
 * run again by a later chat, at most once a minute, until one finishes. A journal whose own recovery failed is not
 * part of that: it is retried on the next start. Never throws.
 */
export function ensureRunsRecovered(now = Date.now()): void {
  registerPendingRunChanges();
  const g = agentGlobals();
  if (g.runsRecovered === true || (typeof g.runsRecovered === "number" && now < g.runsRecovered)) return;
  g.runsRecovered = now + RECOVERY_RECHECK_MS;
  try { if (!recoverInterruptedRuns(now).waiting.length) g.runsRecovered = true; }
  catch { warn("run recovery deferred"); }
}

/**
 * One recovery pass over this database's journals. `read` reads a journal (a seam for tests); when it throws (a read
 * error that may pass), the journal is left as it is and the pass is not finished, so a later chat looks again.
 */
export function recoverInterruptedRuns(now = Date.now(), read: (path: string) => JournalState | null = readRunJournal): RecoveryReport {
  const report: RecoveryReport = { recovered: [], skipped: [], waiting: [], failed: [], stopped: 0 }, store = storeName();
  const later = (id: string) => { report.skipped.push(id); report.waiting.push(id); };
  for (const path of listRunJournals(journalRoot())) {
    const id = basename(path).replace(/\.jsonl$/, "");
    // This first read only says whose the journal is. Nothing else in it is trusted until its writer is certainly
    // gone: a live writer can still add a change, or take one back, after it.
    let state: JournalState | null;
    try { state = read(path); } catch { later(id); warn("run journal could not be read; retried later"); continue; }
    if (!state) {
      let pending: boolean;
      try { pending = journalHeaderPending(path, now, HEADER_GRACE_MS); } catch { later(id); continue; }
      if (pending) { later(id); continue; }
      // A writer may have finished its header between that read and the check (the file was empty, and now its first
      // line is whole): read it again, and set it aside only if the whole header still does not read.
      try { state = read(path); } catch { later(id); warn("run journal could not be read; retried later"); continue; }
      if (!state) {
        try { setJournalAside(path); } catch { /* gone */ }
        warn("run journal unreadable; set aside");
        continue;
      }
    }
    const h = state.header;
    // Another database's journal (or one that names none) is never read further: no orphan stop, no receipt, no delete.
    if (h.store !== store) { report.skipped.push(h.runId); continue; }
    if (!abandoned(h, path)) {
      report.skipped.push(h.runId);
      if (h.boot !== bootId() && !agentGlobals().runs.has(h.runId)) report.waiting.push(h.runId);
      continue;
    }
    // The writer is gone, so the file is final now: read it again, and act only on what this read says.
    try { state = read(path); } catch { later(h.runId); warn("run journal could not be read; retried later"); continue; }
    if (!state || state.header.runId !== h.runId) {
      try { setJournalAside(path); } catch { /* gone */ }
      warn("run journal unreadable; set aside");
      continue;
    }
    // Never inside a store transaction someone else opened: if it rolled back, the receipt would go with it while the
    // journal was already deleted. The pass waits for a later chat instead. A read of the store comes first: outside
    // every level the store opened, it rolls back a failed transaction that its rollback could not end (the store
    // leaves that to its next statement), which would otherwise look held for good. A store that cannot be opened or
    // read fails the attempt below, as before.
    let held = false;
    try {
      const target = getStore({ workspaceId: h.workspaceId, userId: h.userId });
      try { agentChangeMarks(target, h.runId); } catch { /* the attempt meets it */ }
      held = target.inTransaction;
    } catch { /* the attempt meets it */ }
    if (held) { later(h.runId); continue; }
    try {
      // The whole journal is checked before anything is done for it, the orphan stop included.
      checkRun(state);
      report.stopped += stopOrphanedAgent(h.runId, state.children);
      finishRun(state);
      removeJournal(path);
      record((l) => l.finish(h.runId, "error"), h.workspaceId);
      report.recovered.push(h.runId);
    } catch (e) {
      report.failed.push(h.runId);
      // The store could not be used just now (full, busy, an I/O error): nothing is wrong with the journal, so it is not
      // counted toward setting it aside, and the pass is not finished, so a later chat tries it again.
      if (storageTrouble(e)) { report.waiting.push(h.runId); warn("run recovery failed on storage; attempt not counted; retried later"); continue; }
      try {
        if (state.attempts + 1 >= MAX_RECOVERY_ATTEMPTS) { setJournalAside(path); warn("run recovery failed; journal set aside"); }
        else if (countAttempt(path)) warn("run recovery failed; retried on the next start");
        // The attempt could not be written (a full disk, say): the journal stays as it was, uncounted, and the pass is
        // not finished, so a later chat tries it again.
        else { report.waiting.push(h.runId); warn("run recovery failed; attempt not counted; retried later"); }
      } catch { warn("run recovery failed"); }
    }
  }
  return report;
}

/** SQLite primary result codes of a store that cannot be used just now: busy, locked, no memory, read-only, I/O, full, cannot open, protocol. */
const STORAGE_SQLITE_CODES: ReadonlySet<number> = new Set([5, 6, 7, 8, 10, 13, 14, 15]);
const STORAGE_SQLITE_NAMES = ["SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_NOMEM", "SQLITE_READONLY", "SQLITE_IOERR", "SQLITE_FULL", "SQLITE_CANTOPEN", "SQLITE_PROTOCOL"];
const STORAGE_ERRNO: ReadonlySet<string> = new Set(["ENOSPC", "EDQUOT", "EIO", "EAGAIN", "EBUSY", "EMFILE", "ENFILE", "ENOMEM", "EROFS"]);
/**
 * The store's own transaction errors (@stash/data): SQLite lost the transaction by itself (disk full, an I/O error)
 * after the code that saw why caught it, or a rollback failed twice. Either way nothing committed, and the reason is
 * the database, not the journal.
 */
const STORAGE_STORE_CODES: ReadonlySet<string> = new Set(["ERR_STASH_TRANSACTION_LOST", "ERR_STASH_ROLLBACK_FAILED"]);
/**
 * Whether a recovery attempt failed on storage that may work later, not on the journal: node:sqlite's errcode (its
 * primary code, the low byte), a SQLite code name, a system error code, or a store transaction error, on the error or
 * its causes.
 */
export function storageTrouble(e: unknown): boolean {
  for (let x = e, depth = 0; x !== null && typeof x === "object" && depth < 5; x = (x as { cause?: unknown }).cause, depth++) {
    const { code, errcode } = x as { code?: unknown; errcode?: unknown };
    if (typeof errcode === "number" && STORAGE_SQLITE_CODES.has(errcode & 0xff)) return true;
    if (typeof code === "string" && (STORAGE_ERRNO.has(code) || STORAGE_STORE_CODES.has(code) || STORAGE_SQLITE_NAMES.some((name) => code === name || code.startsWith(`${name}_`)))) return true;
  }
  return false;
}

/**
 * Counts a failed attempt beside the journal, whose own bytes stay as they are (a cut-off last line included). False
 * when the count could not be written (storage): nothing was changed.
 */
function countAttempt(path: string): boolean {
  try { noteRecoveryAttempt(path); return true; } catch { return false; }
}

/**
 * Written by a process that is certainly gone. Anything short of positive evidence waits, however long past the run's
 * deadline: a writer that still runs can still add a change or take one back, so nothing in its file is final yet.
 * - This process's pid: the writer may be another realm of this very process (a worker thread, or a copy of this
 *   module with its own globals and boot id), so pid and start say nothing. It is gone only when the writer's recorded
 *   start shows an earlier process, or when no file descriptor of this process holds the journal open (a live writer
 *   keeps its file open until its run ends). Waits when that cannot be read, for any descriptor (heldOpenHere).
 * - Another pid: gone when the OS says no process has it (ESRCH, and nothing else: processAlive), or when the process
 *   that has it now certainly is not the writer (compareStarts says "other"). A start that is missing, or not
 *   comparable with the live one, waits.
 */
function abandoned(h: JournalHeader, path: string): boolean {
  if (h.boot === bootId() || agentGlobals().runs.has(h.runId)) return false;
  if (h.pid === process.pid) return compareStarts(h.start, ownStart()) === "other" || heldOpenHere(path) === false;
  if (!processAlive(h.pid)) return true;
  return compareStarts(h.start, processStartTime(h.pid)) === "other";
}

/**
 * Whether a file descriptor of this process (any thread or realm of it) has the file at `path` open, by device and
 * inode: /dev/fd lists this process's descriptors on Linux and macOS. Null when that cannot be read: the file or the
 * list cannot be read, or a listed descriptor cannot be looked at for any reason but EBADF (closed since it was listed,
 * as the listing's own is). A descriptor whose look fails otherwise (EIO, say) may be the writer's, so it is unknown,
 * never taken for closed.
 */
export function heldOpenHere(path: string): boolean | null {
  let target, fds: string[];
  try { target = lstatSync(path, { bigint: true }); fds = readdirSync("/dev/fd"); } catch { return null; }
  for (const name of fds) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const s = fstatSync(Number(name), { bigint: true });
      if (s.dev === target.dev && s.ino === target.ino) return true;
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EBADF") return null; }
  }
  return false;
}

/** A start identity (processStartTime) split into its kind, its OS boot and the start within that boot. */
function startParts(id: string): { kind: string; boot: string; stable: boolean; at: string } | null {
  const linux = /^proc:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}):(\d+)$/.exec(id);
  if (linux) return { kind: "proc", boot: linux[1]!.toLowerCase(), stable: true, at: linux[2]! };
  const ps = /^ps-utc:(session:[0-9a-f-]{36}|boottime:\d+\.\d+):(.+)$/.exec(id);
  if (ps && LSTART_RE.test(ps[2]!)) return { kind: "ps-utc", boot: ps[1]!, stable: ps[1]!.startsWith("session:"), at: ps[2]! };
  return null;
}

/**
 * What two start identities of one pid (processStartTime: the one a journal recorded, and the live one) say about the
 * process: "same", "other", or "unknown". "other" needs positive evidence: both of the same kind, read in the same OS
 * boot, with different starts; or both with a stable boot id (Linux's boot id, macOS's boot session UUID) that differ,
 * so the boot the first was read in is over. Anything else is "unknown": a missing or malformed identity, two kinds,
 * or boots that cannot be compared (a boot time read as a fallback can move with the clock, and one process may have
 * read the session UUID while another fell back to the boot time).
 */
export function compareStarts(recorded: string | null | undefined, live: string | null | undefined): "same" | "other" | "unknown" {
  const a = recorded ? startParts(recorded) : null, b = live ? startParts(live) : null;
  if (!a || !b || a.kind !== b.kind) return "unknown";
  if (a.boot === b.boot) return a.at === b.at ? "same" : "other";
  return a.stable && b.stable ? "other" : "unknown";
}

/** False only when the OS says no process has the pid (ESRCH). Any other answer (EPERM, an error it should not give) may be the writer. */
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** Runs a command for osBootId and processStartTime: a seam, so their non-Linux paths are tested without a real one. */
export type ProcessProbe = (command: string, args: readonly string[], env: NodeJS.ProcessEnv) => { status: number | null; stdout: string };
const runProbe: ProcessProbe = (command, args, env) => {
  const out = spawnSync(command, [...args], { encoding: "utf8", timeout: 2000, env });
  return { status: out.status, stdout: typeof out.stdout === "string" ? out.stdout : "" };
};

const OS_BOOT = Symbol.for("stash.os-boot");
/**
 * This boot of the operating system (readOsBootId), read once: it cannot change while this process runs. An unreadable
 * one is read again next time.
 */
export function osBootId(): string | null {
  const g = globalThis as typeof globalThis & { [OS_BOOT]?: string | null };
  if (g[OS_BOOT] !== undefined) return g[OS_BOOT];
  const id = readOsBootId();
  if (id) g[OS_BOOT] = id;
  return id;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/**
 * An id for this boot of the operating system, new on every reboot, so a process start recorded before a reboot never
 * matches one after it. Linux: its boot id. macOS: its boot session UUID, which a clock change leaves alone. Elsewhere,
 * or when that cannot be read: the boot time to the microsecond, which a stepped clock can shift (a run's processes are
 * then no longer confirmed, and are left alone). Null when none can be read.
 */
export function readOsBootId(platform: NodeJS.Platform = process.platform, probe: ProcessProbe = runProbe): string | null {
  if (platform === "linux") {
    try {
      const raw = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return UUID_RE.test(raw) ? raw : null;
    } catch { return null; }
  }
  const sysctl = (name: string): string => {
    try {
      const out = probe("sysctl", ["-n", name], { ...process.env, LC_ALL: "C", LANG: "C" });
      return out.status === 0 ? out.stdout.trim() : "";
    } catch { return ""; }
  };
  const session = sysctl("kern.bootsessionuuid");
  if (UUID_RE.test(session)) return `session:${session.toLowerCase()}`;
  const m = /^\{\s*sec\s*=\s*(\d+),\s*usec\s*=\s*(\d+)\s*\}/.exec(sysctl("kern.boottime"));
  return m ? `boottime:${m[1]}.${m[2]}` : null;
}

/** ps lstart in the C locale, spaces collapsed: "Sun Nov 1 08:30:00 2026". */
const LSTART_RE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2} \d\d:\d\d:\d\d \d{4}$/;

/**
 * Who a process is, for good: this OS boot, its pid (the caller's) and when it started. Linux: the start tick from
 * /proc, counted from this boot. Elsewhere: ps lstart to the second, read in UTC and the C locale, since local time
 * repeats an hour when the clock goes back (two starts an hour apart would read the same) and its words vary by
 * locale; a pid comes round again only after the whole pid range is used, never within a second. Null when any part
 * cannot be read or is not in that exact form; callers then treat the process as not confirmed.
 */
export function processStartTime(pid: number, platform: NodeJS.Platform = process.platform, probe: ProcessProbe = runProbe): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  const boot = osBootId();
  if (!boot) return null;
  if (platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8"), fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return /^\d+$/.test(fields[19] ?? "") ? `proc:${boot}:${fields[19]}` : null;
    } catch { return null; }
  }
  try {
    const ps = probe("ps", ["-o", "lstart=", "-p", String(pid)], { ...process.env, TZ: "UTC0", LC_ALL: "C", LANG: "C" });
    const at = ps.status === 0 ? ps.stdout.trim().replace(/\s+/g, " ") : "";
    return LSTART_RE.test(at) ? `ps-utc:${boot}:${at}` : null;
  } catch { return null; }
}

/**
 * Stops an agent CLI process group that outlived its server. Only a group whose leader is the very process the run
 * started is touched: its recorded identity (OS boot, pid and start time) must equal the live one. A process whose
 * identity was not recorded, or cannot be read now, is left running: ownership that is not certain fails closed.
 */
export function stopOrphanedAgent(runId: string, children: readonly JournalChild[], identify: (pid: number) => string | null = processStartTime): number {
  let stopped = 0;
  const seen = new Set<number>();
  for (const { pid, start } of children) {
    if (pid <= 1 || pid === process.pid || seen.has(pid)) continue;
    seen.add(pid);
    try { process.kill(-pid, 0); } catch { continue; }
    const now = identify(pid), same = start !== null && now !== null && now === start;
    if (!same) { warn("orphaned agent not confirmed; left running"); continue; }
    try { process.kill(-pid, "SIGKILL"); stopped++; } catch { /* gone */ }
  }
  return stopped;
}

/**
 * Throws unless the journal can be acted on: it is certain (a line that cannot be read may be a kept change, the only
 * evidence of its write, or a retract), every change the store holds a commit mark for is in it, and, in a version 1
 * journal, no retract takes back a change that still holds its mark. Otherwise the whole run waits, journal, marks and
 * media holds kept, its orphan left alone, and is set aside byte for byte after the last attempt for a person to look
 * at. Returns the marks.
 *
 * A retract of a marked change is legitimate from version 2 on: a take-back whose mark could not be removed still
 * writes its retract, and every line there is chained to the one before it, so an edited line reads as damage. A
 * version 1 line stands alone (plain JSON, or sealed by itself), so a retract whose number was changed would read as
 * well as the real one, take a committed change off the receipt and clear its mark: that contradiction is not settled
 * here.
 */
function checkRun(state: JournalState, store = getStore({ workspaceId: state.header.workspaceId, userId: state.header.userId })): Set<number> {
  if (state.uncertain) throw new Error("run journal is not certain");
  const marked = agentChangeMarks(store, state.header.runId), read = new Set([...state.changes.map((c) => c.n), ...state.retracted]);
  if ([...marked].some((n) => !read.has(n))) throw new Error("run journal is missing committed changes");
  if (state.header.v === 1 && state.retracted.some((n) => marked.has(n))) throw new Error("version 1 run journal takes back a committed change");
  return marked;
}

/**
 * Stores the run's receipt and settles its reply, in one transaction on the run's own store. Only changes whose commit
 * mark is on the store go on the receipt: a journal line whose write never committed (the server stopped between the
 * line and the commit) has none, and neither has a kept change that was cancelled (from version 4, whose kept changes
 * are marked when prepared). The marks are cleared in the same transaction.
 */
function finishRun(state: JournalState): void {
  const h = state.header, store = getStore({ workspaceId: h.workspaceId, userId: h.userId });
  const receipts = new ReceiptStore(store), agent = new AgentStore(store), receiptId = receiptIdFor(h.runId);
  store.transaction(() => {
    // Checked again inside the transaction. A prepared change kept unconfirmed (JournalChange.keep) goes on the receipt
    // as it is, for the receipt's reader to settle: from version 4 only while its mark (written when it was prepared,
    // taken off by a cancel) is there, so a cancel counts even when its retract line is lost; in versions 1 to 3,
    // which wrote no mark for it, without one. Any other change only with its commit mark.
    const legacyKeep = state.header.v < 4, marked = checkRun(state, store);
    const committed = state.changes.filter((c) => marked.has(c.n) || (legacyKeep && c.keep));
    let receipt: AgentReceipt | null = receipts.get(receiptId);
    if (!receipt && committed.length) {
      const labels = committed.flatMap((c) => (c.label ? [c.label] : []));
      receipt = receipts.record({ id: receiptId, runId: h.runId, scope: h.scope, summary: receiptSummary(labels, committed.length), changes: committed.map((c) => c.change) });
    }
    clearAgentChangeMarks(store, h.runId);
    // The receipt never waits on the reply. A reply that cannot be written back (it holds an event of a tool this server
    // no longer has, which the store reads back as tool_other and refuses to write, or it is gone) is left as it was,
    // and the receipt is stored: undo needs it, the reply only shows it. Storage trouble still fails the whole attempt.
    try { store.transaction(() => settleReply(agent, state, receipt)); }
    catch (e) { if (storageTrouble(e)) throw e; warn("run reply could not be settled; the receipt is stored without it"); }
  });
}

function settleReply(agent: AgentStore, state: JournalState, receipt: AgentReceipt | null): void {
  const h = state.header;
  if (!agent.getConversation(h.conversationId)) return;
  const messages = agent.listMessages(h.conversationId);
  const receiptEvent: ReceiptEvent | null = receipt
    ? { type: "receipt", receiptId: receipt.id, summary: receipt.summary, undoable: receipt.undoneAt === null, changeCount: receipt.changes.length }
    : null;
  // The run's own reply is one that starts with this run, and with no other: the one the journal names when it is,
  // else the one found by its start (the server can stop after the reply's first save and before its id reached the
  // journal). A message the journal names that another run started, or that no run started, is never this run's.
  const ownReply = (m: ChatMessage) => m.role === "assistant" && m.events.some((e) => e.type === "start" && e.runId === h.runId) &&
    !m.events.some((e) => e.type === "start" && e.runId !== h.runId);
  const named = state.replyId ? messages.find((m) => m.id === state.replyId) : undefined;
  const own = named && ownReply(named) ? named : messages.find(ownReply);
  if (state.replyId || own) {
    // A reply the user deleted stays deleted; the receipt is still there for undo. Every save while the run is live
    // ends with the interrupted placeholder; only the run's final save does not. A reply without it was finished, even
    // when the journal outlived the run (a crash between the final save and the journal's removal).
    const last = own?.events.at(-1), finished = state.ended || !(last && isErrorWith(last, INTERRUPTED_MESSAGE));
    if (own) update(agent, h.conversationId, own, settledEvents(own.events, receiptEvent, finished));
    return;
  }
  const at = messages.findIndex((m) => m.id === h.userMessageId);
  if (at < 0) return;
  const next = messages[at + 1];
  if (!next) agent.appendMessage({ conversationId: h.conversationId, role: "assistant", text: "", events: settledEvents([], receiptEvent, false), context: null });
  // A reply an earlier recovery appended for this run (no run started it); one that a run started is that run's.
  else if (next.role === "assistant" && next.events.some((e) => isErrorWith(e, RESTART_MESSAGE)) && !next.events.some((e) => e.type === "start")) {
    update(agent, h.conversationId, next, settledEvents(next.events, receiptEvent, true));
  }
  // Otherwise the conversation went on without this run's reply: it is left as it is.
}

function update(agent: AgentStore, conversationId: string, reply: ChatMessage, events: ChatEvent[]): void {
  if (JSON.stringify(events) !== JSON.stringify(reply.events)) agent.updateReply(conversationId, reply.id, reply.text, events);
}

/**
 * The reply's events with the receipt and, unless the run had already ended, the restart line. The receipt goes before
 * a closing error, as a run that ends normally stores it. Applying it twice changes nothing.
 */
export function settledEvents(events: readonly ChatEvent[], receipt: ReceiptEvent | null, ended: boolean): ChatEvent[] {
  const out = [...events];
  const terminal = (e: ChatEvent | undefined) => !!e && e.type === "error" && !isErrorWith(e, INTERRUPTED_MESSAGE);
  if (!ended && !terminal(out.at(-1))) {
    while (out.length && isErrorWith(out.at(-1)!, INTERRUPTED_MESSAGE)) out.pop();
    out.push({ type: "error", code: "agent_error", message: RESTART_MESSAGE });
  }
  if (receipt && !out.some((e) => e.type === "receipt" && e.receiptId === receipt.receiptId)) {
    if (out.at(-1)?.type === "error") out.splice(out.length - 1, 0, receipt); else out.push(receipt);
  }
  return out;
}
