/**
 * Per-run progress journal. Each agent run appends one JSON line per event that recovery needs: the run header, the
 * reply message id, every change recordRunChange accepted (and a retract line for one whose write did not commit), the
 * agent CLI's process group and the receipt once it is stored. A run that ends cleanly deletes its file. A file that is still there on the next start belongs to a server
 * that stopped mid-run, and ./index.ts turns it into that run's receipt and final reply.
 *
 * It holds ids and the recorded changes exactly as the routes passed them. It never holds chat text.
 * Only node:fs is used here, so a test can load this file in a plain Node process and kill it mid-write.
 */
import {
  closeSync, constants, fdatasyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { join } from "node:path";

export const JOURNAL_VERSION = 1;
export const RUN_ID_RE = /^r_[a-f0-9]{32}$/;
const FILE_RE = /^r_[a-f0-9]{32}\.jsonl$/, SUFFIX = ".jsonl", FAILED_SUFFIX = ".failed";
const ID_MAX = 200;
/** 500 changes of up to about 1 MiB each, with headroom. A bigger file is not a journal this server wrote. */
export const MAX_JOURNAL_BYTES = 768 * 1024 * 1024;
/** Kept free below MAX_JOURNAL_BYTES for the lines that follow the changes: retracts, receipt, end and attempts. */
const CONTROL_BYTES = 1024 * 1024;

export interface JournalHeader {
  v: typeof JOURNAL_VERSION; t: "run"; runId: string;
  /** The writing process: its random boot id and pid, so recovery never takes a run that is still live. */
  boot: string; pid: number;
  startedAt: string; deadlineAt: number;
  workspaceId: string; userId: string; scope: string; conversationId: string; userMessageId: string;
}
export type JournalHeaderInput = Omit<JournalHeader, "v" | "t">;
export interface JournalChange { n: number; change: Record<string, unknown>; label?: string }
/** Why a change line was not written. Nothing of it is kept, apart from a cut-off partial line the reader ignores. */
export type JournalRefusal = "invalid" | "full" | "failed";
export interface JournalState {
  header: JournalHeader;
  replyId: string | null;
  changes: JournalChange[];
  children: number[];
  receipt: { receiptId: string; changes: number } | null;
  /** The run reached the end of finish(); only the final clean-up did not complete. */
  ended: boolean;
  /** Recovery attempts that failed so far. */
  attempts: number;
  /** Lines after the last whole one were cut off or unreadable and were left out. */
  torn: boolean;
}

export interface RunJournal {
  readonly path: string;
  /** True once a write or flush failed; later writes are skipped and later changes refused. */
  readonly failed: boolean;
  /** Bytes still free for change lines. */
  readonly room: number;
  reply(replyId: string): void;
  /**
   * Writes one change line. Returns its number once the whole line is written to the file (a crash of this process
   * no longer loses it; the flush to disk follows at the end of the tick). Otherwise the reason, and nothing is kept:
   * "invalid" (not JSON, the journal stays usable), "full" (the line does not fit in `room`), "failed" (this or an
   * earlier write or flush failed).
   */
  change(change: Record<string, unknown>, label?: string): number | JournalRefusal;
  /** Takes back change `n`, whose write did not commit. */
  retract(n: number): void;
  child(pid: number): void;
  receipt(receiptId: string, changes: number): void;
  /** The run ended and everything it recorded is stored: close and delete the journal. */
  discard(): void;
  /** The run ended but something was not stored: mark the end and keep the file for recovery on the next start. */
  keep(): void;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
// Ids are written by this server, but the file is re-read after a crash: plain text, one line, bounded.
const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= ID_MAX && !/[\x00-\x1f\x7f]/.test(v);
const isPid = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 1;

/** The journal folder: private to the web OS user, like the run credential folder next to it. */
export function ensureJournalDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertJournalDir(dir);
  return dir;
}
function assertJournalDir(dir: string): void {
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.mode % 512 !== 0o700 || (process.getuid && stat.uid !== process.getuid()))
    throw new Error("unsafe run journal directory");
}

function writeAll(fd: number, text: string | Buffer): void {
  const buf = typeof text === "string" ? Buffer.from(text, "utf8") : text;
  for (let off = 0; off < buf.length;) off += writeSync(fd, buf, off, buf.length - off);
}

export function openRunJournal(dir: string, input: JournalHeaderInput, warn: (what: string) => void = () => undefined, opts: { maxBytes?: number } = {}): RunJournal {
  if (!RUN_ID_RE.test(input.runId)) throw new Error("invalid run identity");
  const header: JournalHeader = { v: JOURNAL_VERSION, t: "run", ...input };
  if (!validHeader(header)) throw new Error("invalid run journal header");
  const path = join(ensureJournalDir(dir), `${input.runId}${SUFFIX}`);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_APPEND, 0o600);
  const limit = (opts.maxBytes ?? MAX_JOURNAL_BYTES) - CONTROL_BYTES;
  const retracted = new Set<number>();
  let open = true, failed = false, n = 0, bytes = 0, pending: NodeJS.Immediate | undefined;
  const fail = (what: string) => { if (!failed) { failed = true; warn(what); } };
  // Data reaches the OS on every write, so a crashed process loses nothing. The flush to disk is batched per tick,
  // so a route that records many changes in one go pays for one flush.
  const flush = () => { pending = undefined; if (open && !failed) try { fdatasyncSync(fd); } catch { fail("run journal flush failed"); } };
  const sync = (now: boolean) => { if (now) { clearImmediate(pending); flush(); } else pending ??= setImmediate(flush); };
  const put = (buf: Buffer): boolean => {
    try { writeAll(fd, buf); bytes += buf.length; return true; } catch { fail("run journal write failed"); return false; }
  };
  const write = (line: Record<string, unknown>, now = false) => {
    if (!open || failed) return;
    if (put(Buffer.from(`${JSON.stringify(line)}\n`, "utf8"))) sync(now);
  };
  const change = (value: Record<string, unknown>, label?: string): number | JournalRefusal => {
    if (!open || failed) return "failed";
    let text: string | undefined;
    try { text = JSON.stringify({ t: "change", n: n + 1, change: value, ...(label ? { label } : {}) }); } catch { return "invalid"; }
    if (typeof text !== "string") return "invalid";
    const buf = Buffer.from(`${text}\n`, "utf8");
    if (bytes + buf.length > limit) return "full";
    if (!put(buf)) return "failed";
    sync(false);
    return ++n;
  };
  const close = (remove: boolean) => {
    if (!open) return;
    if (!remove && !failed) { clearImmediate(pending); flush(); }
    open = false; clearImmediate(pending); pending = undefined;
    try { closeSync(fd); } catch { /* already closed */ }
    if (remove) try { removeJournal(path); } catch { warn("run journal not removed"); }
  };
  write(header as unknown as Record<string, unknown>, true);
  if (failed) { close(true); throw new Error("run journal not written"); }
  return {
    path,
    get failed() { return failed; },
    get room() { return failed || !open ? 0 : Math.max(0, limit - bytes); },
    reply: (replyId) => { if (isId(replyId)) write({ t: "reply", replyId }); },
    change,
    retract: (k) => { if (Number.isSafeInteger(k) && k >= 1 && k <= n && !retracted.has(k)) { retracted.add(k); write({ t: "retract", n: k }); } },
    child: (pid) => { if (isPid(pid)) write({ t: "child", pid }, true); },
    receipt: (receiptId, changes) => write({ t: "receipt", receiptId, changes }, true),
    discard: () => close(true),
    keep: () => { write({ t: "end" }, true); close(false); },
  };
}

function validHeader(h: unknown): h is JournalHeader {
  if (!isRecord(h)) return false;
  return h.v === JOURNAL_VERSION && h.t === "run" && typeof h.runId === "string" && RUN_ID_RE.test(h.runId) &&
    typeof h.boot === "string" && /^[a-f0-9]{32}$/.test(h.boot) && isPid(h.pid) &&
    typeof h.startedAt === "string" && !Number.isNaN(Date.parse(h.startedAt)) && Number.isSafeInteger(h.deadlineAt) &&
    isId(h.workspaceId) && isId(h.userId) && isId(h.scope) && isId(h.conversationId) && isId(h.userMessageId);
}

/** Reads a journal. Anything after the first unreadable line is left out. Null when the header itself is unusable. */
export function readRunJournal(path: string): JournalState | null {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > MAX_JOURNAL_BYTES) return null;
  const lines = readFileSync(path, "utf8").split("\n");
  let header: JournalHeader | null = null, torn = false, broken = false;
  const state = { replyId: null as string | null, changes: [] as JournalChange[], children: [] as number[], receipt: null as JournalState["receipt"], ended: false, attempts: 0 };
  const seq = { lastN: 0 };
  for (const [i, raw] of lines.entries()) {
    if (!raw) continue;
    let line: unknown;
    try { line = JSON.parse(raw); } catch { line = undefined; }
    // A recovery attempt is counted even after a cut-off line, so a damaged file cannot be retried forever.
    if (isRecord(line) && line.t === "attempt" && Object.keys(line).length === 1) { state.attempts++; continue; }
    if (broken) continue;
    if (i === 0) { if (!validHeader(line)) return null; header = line; continue; }
    if (!isRecord(line) || !takeLine(state, seq, line)) { torn = broken = true; continue; }
  }
  return header ? { header, ...state, torn } : null;
}

function takeLine(s: Omit<JournalState, "header" | "torn">, seq: { lastN: number }, line: Record<string, unknown>): boolean {
  switch (line.t) {
    case "reply": if (!isId(line.replyId) || s.replyId !== null) return false; s.replyId = line.replyId; return true;
    case "change":
      if (line.n !== seq.lastN + 1 || !isRecord(line.change) || (line.label !== undefined && typeof line.label !== "string")) return false;
      seq.lastN = line.n as number;
      s.changes.push({ n: seq.lastN, change: line.change, ...(typeof line.label === "string" && line.label ? { label: line.label } : {}) }); return true;
    case "retract": {
      const i = s.changes.findIndex((c) => c.n === line.n);
      if (i < 0) return false;
      s.changes.splice(i, 1); return true;
    }
    case "child": if (!isPid(line.pid)) return false; s.children.push(line.pid); return true;
    case "receipt":
      if (!isId(line.receiptId) || !Number.isSafeInteger(line.changes) || (line.changes as number) < 0) return false;
      s.receipt = { receiptId: line.receiptId, changes: line.changes as number }; return true;
    case "end": s.ended = true; return true;
    default: return false;
  }
}

/** Journal files in the folder, oldest name order. A missing folder has none. */
export function listRunJournals(dir: string): string[] {
  try { assertJournalDir(dir); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  return readdirSync(dir).filter((name) => FILE_RE.test(name)).sort().map((name) => join(dir, name));
}

/**
 * Every change line in the folder's journals, pending and set aside, for callers that must keep what those changes
 * name (the upload sweep). Lenient on purpose: retracted changes and lines after a damaged one are included too, and
 * a file whose header cannot be read counts for every workspace. Throws when the folder is not safe to read.
 */
export function scanJournalChanges(dir: string, workspaceId?: string): Array<Record<string, unknown>> {
  try { assertJournalDir(dir); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  const out: Array<Record<string, unknown>> = [];
  for (const name of readdirSync(dir).sort()) {
    if (!FILE_RE.test(name) && !(name.endsWith(FAILED_SUFFIX) && FILE_RE.test(name.slice(0, -FAILED_SUFFIX.length)))) continue;
    const path = join(dir, name), stat = lstatSync(path);
    if (!stat.isFile()) continue;
    const found: Array<Record<string, unknown>> = [];
    let header: unknown;
    for (const [i, raw] of readFileSync(path, "utf8").split("\n").entries()) {
      let line: unknown;
      try { line = raw ? JSON.parse(raw) : undefined; } catch { continue; }
      if (i === 0) header = line;
      if (isRecord(line) && line.t === "change" && isRecord(line.change)) found.push(line.change);
    }
    if (workspaceId === undefined || !validHeader(header) || header.workspaceId === workspaceId) out.push(...found);
  }
  return out;
}

/** Counts one failed recovery attempt on a journal nobody writes any more. */
export function noteRecoveryAttempt(path: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND);
  try { writeAll(fd, `\n${JSON.stringify({ t: "attempt" })}\n`); } finally { closeSync(fd); }
}

/** Takes a journal out of recovery and keeps it beside the others for a person to look at. */
export function setJournalAside(path: string): string {
  const to = `${path}${FAILED_SUFFIX}`;
  renameSync(path, to);
  return to;
}

export function removeJournal(path: string): void {
  try { unlinkSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
}
