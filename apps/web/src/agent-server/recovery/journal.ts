/**
 * Per-run progress journal. Each agent run appends one JSON line per event that recovery needs: the run header, the
 * reply message id, every change recordRunChange accepted (and a retract line for one whose write did not commit), the
 * agent CLI's process group and the receipt once it is stored. A run that ends cleanly deletes its file. A file that is still there on the next start belongs to a server
 * that stopped mid-run, and ./index.ts turns it into that run's receipt and final reply.
 *
 * It holds ids and the recorded changes exactly as the routes passed them. It never holds chat text. Every line starts
 * with the seal of the line before it ("p") and ends with its own seal ("c"): the CRC-32 of the previous seal and its
 * own JSON text (journalLine). So a line that was changed, dropped or moved on disk is read as damage, never as data,
 * and a cut-off last line can still be placed: its "p" says which line it followed. Version 4 lines read exactly as
 * version 3 lines; what changed is that a kept change (JournalChange.keep) has a commit mark from the moment it is
 * prepared and counts only with it, like every other change. Version 3, version 2 journals (no "p") and version 1
 * journals (plain JSON lines, or lines each sealed on its own), which earlier builds of this server wrote, are still
 * read; a cut-off last line in versions 1 and 2 cannot be placed, so it leaves them uncertain. Only Node built-ins (node:fs,
 * node:path, node:zlib) are used here, so a test can load this file in a plain Node process and kill it mid-write.
 */
import {
  closeSync, constants, fdatasyncSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync,
  renameSync, unlinkSync, writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { crc32 } from "node:zlib";

/**
 * The version this server writes: 4, lines linked to the one before at both ends (as in 3), and kept changes counted
 * only with their commit mark. 3, 2 and 1 are still read.
 */
export const JOURNAL_VERSION = 4;
export const RUN_ID_RE = /^r_[a-f0-9]{32}$/;
const FILE_RE = /^r_[a-f0-9]{32}\.jsonl$/, SUFFIX = ".jsonl", FAILED_SUFFIX = ".failed";
const ID_MAX = 200;
/**
 * 500 changes of up to about 1 MiB each, with headroom, and small enough to read back as one string (V8 strings stop
 * at 512 MiB). A bigger file is not a journal this server wrote.
 */
export const MAX_JOURNAL_BYTES = 510 * 1024 * 1024;
/** Kept free below MAX_JOURNAL_BYTES for the lines that follow the changes: retracts, receipt and end. */
const CONTROL_BYTES = 1024 * 1024;

export interface JournalHeader {
  v: 1 | 2 | 3 | 4; t: "run"; runId: string;
  /** The writing process: its random boot id and pid, so recovery never takes a run that is still live. */
  boot: string; pid: number;
  /**
   * The writing process's start identity as recovery's processStartTime reads it (OS boot and start time), so a pid a
   * later process reused is not taken for the writer. Null when it could not be read; absent in version 1.
   */
  start?: string | null;
  startedAt: string; deadlineAt: number;
  workspaceId: string; userId: string; scope: string; conversationId: string; userMessageId: string;
  /**
   * The store database the run wrote to, by its file name (journals sit next to it, so a name names one database in the
   * folder). Recovery touches only journals of its own database; one without this is never recovered.
   */
  store?: string;
}
export type JournalHeaderInput = Omit<JournalHeader, "v" | "t">;
/**
 * One change line. `keep`: a prepared change that goes on the receipt unconfirmed, for the receipt's reader to settle
 * against its own evidence (prepareRunChange's keepUnconfirmed). From version 4 it has a commit mark from the moment
 * it is prepared, and counts only while that mark is there (a cancel takes it off); in versions 1 to 3 it counts
 * without one.
 */
export interface JournalChange { n: number; change: Record<string, unknown>; label?: string; keep?: true }
/** The agent CLI a run started, with its start time when it could be read, so a reused pid is never taken for it. */
export interface JournalChild { pid: number; start: string | null }
/** Why a change line was not written. Nothing of it is kept, apart from a cut-off partial line the reader ignores. */
export type JournalRefusal = "invalid" | "full" | "failed";
export interface JournalState {
  header: JournalHeader;
  replyId: string | null;
  changes: JournalChange[];
  children: JournalChild[];
  receipt: { receiptId: string; changes: number } | null;
  /** The run reached the end of finish(); only the final clean-up did not complete. */
  ended: boolean;
  /** Recovery attempts that failed so far, counted beside the journal (`<path>.attempts`), never in it. */
  attempts: number;
  /** Lines after the last whole one were cut off or unreadable and were left out. */
  torn: boolean;
  /** A whole line could not be read, so lines after it (changes or retracts) may be missing. */
  damaged: boolean;
  /**
   * What the journal says about its changes is not certain: it is damaged, or its cut-off last line could be a change
   * (perhaps a kept one, the only evidence of its write) or a retract (perhaps of a change that would then count).
   * A cut-off child, reply, receipt or end line leaves it certain.
   */
  uncertain: boolean;
  /** Numbers of the changes a retract line took back. */
  retracted: number[];
}

/**
 * What RunJournal.retract did to change n, as recovery will read it.
 * - "done": recovery can no longer count it. Its retract line is flushed to disk, its line was cut off the end of the
 *   file and that was flushed (only a change that holds no commit mark), the file was set aside and the folder flushed,
 *   or recovery would not count it anyway.
 * - "kept": nothing about it changed, in the file or where the file is, so recovery counts it exactly as before. The
 *   caller keeps it too, and both receipts agree. A later retract may still take it back.
 * - "uncertain": the file did change (a retract line, whole or cut off, or the cut) but that could not be flushed, and
 *   the file could not be set aside for good. A restart reads what the OS holds: the change taken back (a whole
 *   retract), or nothing of the run replayed at all (a cut-off retract, which makes the journal uncertain). Only a power
 *   loss before the OS wrote it out could bring the change back. The caller takes the change off too, so a restart
 *   agrees, and says that the take-back is not certain. Nothing more can be written, so trying again cannot help.
 */
export type RetractOutcome = "done" | "kept" | "uncertain";

export interface RunJournal {
  /** Where the file is now: it moves to `<path>.failed` when it was set aside. */
  readonly path: string;
  /**
   * True once a write or flush failed, the file was set aside, or it is no longer at `path` (moved by anyone else:
   * recovery would not find it). Later writes are skipped and later changes refused.
   */
  readonly failed: boolean;
  /** Bytes still free for change lines. */
  readonly room: number;
  reply(replyId: string): void;
  /**
   * Writes one change line. Returns its number once the whole line is written to the file (a crash of this process
   * no longer loses it; the flush to disk follows at the end of the tick). Otherwise the reason, and nothing is kept:
   * "invalid" (not JSON, the journal stays usable), "full" (the line does not fit in `room`), "failed" (this or an
   * earlier write or flush failed). `keep` marks the line as JournalChange.keep.
   */
  change(change: Record<string, unknown>, label?: string, keep?: boolean): number | JournalRefusal;
  /**
   * Takes back change `n`, whose write did not happen. When the retract line cannot be made durable (the journal
   * fails), what follows depends on `counted`, whether recovery would count change n without the retract: it may hold
   * a commit mark, or it is a kept change. Not counted (false): recovery leaves it out anyway, so the file stays where
   * recovery reads it, with the run's committed changes. Counted or unknown (the default): the change line is cut off
   * the end of the file if nothing follows it but its own retract (no bytes an earlier failed write left), and
   * otherwise the file is set aside (moved, the folder flushed), so recovery never stores a change that did not happen.
   * `marked` (default: as `counted`) says the store may still hold the change's commit mark: such a change is never cut
   * off, since its mark would then stay without its line, which recovery reads as a committed change lost from the file
   * (and the whole run would wait); the file is set aside instead. The file is never deleted for it: it holds the run's
   * other changes, which recovery and the upload sweep still need. See RetractOutcome for the result.
   */
  retract(n: number, counted?: boolean, marked?: boolean): RetractOutcome;
  child(pid: number, start?: string | null): void;
  receipt(receiptId: string, changes: number): void;
  /** The run ended and everything it recorded is stored: close and delete the journal. */
  discard(): void;
  /** The run ended but something was not stored: keep the file for recovery on the next start (writing `end` only if the final reply saved). */
  keep(ended?: boolean): void;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
// Ids are written by this server, but the file is re-read after a crash: plain text, one line, bounded.
const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= ID_MAX && !/[\x00-\x1f\x7f]/.test(v);
const isPid = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 1;
const isStart = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 100 && !/[\x00-\x1f\x7f]/.test(v);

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

export function openRunJournal(dir: string, input: JournalHeaderInput, warn: (what: string) => void = () => undefined, opts: { maxBytes?: number } = {}): RunJournal {
  if (!RUN_ID_RE.test(input.runId)) throw new Error("invalid run identity");
  const header: JournalHeader = { v: JOURNAL_VERSION, t: "run", ...input, start: isStart(input.start) ? input.start : null };
  if (!validHeader(header)) throw new Error("invalid run journal header");
  let path = join(ensureJournalDir(dir), `${input.runId}${SUFFIX}`);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_APPEND, 0o600);
  // The file this run writes, by identity, so a journal that someone else moved is noticed (fileAt).
  let self: { dev: number; ino: number } | null = null;
  try { const s = fstatSync(fd); self = { dev: s.dev, ino: s.ino }; } catch { /* then it cannot be told apart: unusable */ }
  const limit = (opts.maxBytes ?? MAX_JOURNAL_BYTES) - CONTROL_BYTES;
  /** Where each change line starts, and where the last one ends, so the last change can be cut back off. */
  const starts = new Map<number, number>();
  /** The checksum of the last whole line, which the next line's seal chains to; and the one before each change line. */
  let seal = "";
  const sealsBefore = new Map<number, string>();
  const outcomes = new Map<number, Exclude<RetractOutcome, "kept">>();
  let open = true, failed = false, aside = false, asideForGood = false, n = 0, bytes = 0, lastChangeEnd = -1, pending: NodeJS.Immediate | undefined;
  // Bytes past `bytes` that a failed write left in the file (a cut-off line it could not cut back). A later cut would
  // erase them too, and they may be a retract (of an earlier change) that recovery must still read.
  let stray = false;
  const fail = (what: string) => { if (!failed) { failed = true; warn(what); } };
  // Whether the file is still at `path`: a journal moved by anyone else (recovery sets aside only a writer that is
  // gone) is not where recovery looks, so a change written there could never be recovered.
  const fileAt = (): boolean => {
    if (!self) return false;
    try { const s = lstatSync(path); return s.dev === self.dev && s.ino === self.ino; } catch { return false; }
  };
  const usable = (): boolean => {
    if (!open || failed) return false;
    if (fileAt()) return true;
    fail("run journal is no longer where recovery reads it; it takes no more changes");
    return false;
  };
  // A file that may hold a change that did not happen goes where recovery does not look (the upload sweep still does).
  // It is moved, never deleted: the run's other changes in it are still needed. True once the move is on disk.
  const setAside = (why: string): boolean => {
    if (aside) return asideForGood;
    failed = true;
    try {
      const moved = moveAside(path);
      path = moved.to; aside = true; asideForGood = moved.synced;
      warn(moved.synced ? why : `${why}; the move may not survive a power loss`);
    } catch { warn("run journal could not be set aside"); }
    return asideForGood;
  };
  // Data reaches the OS on every write, so a crashed process loses nothing. The flush to disk is batched per tick,
  // so a route that records many changes in one go pays for one flush.
  const flush = () => { pending = undefined; if (open && !failed) try { fdatasyncSync(fd); } catch { fail("run journal flush failed"); } };
  const sync = (now: boolean) => { if (now) { clearImmediate(pending); flush(); } else pending ??= setImmediate(flush); };
  // A write that fails is cut back off. If it cannot be, its bytes stay as the file's last, unterminated line (nothing
  // is written after a failure), which readers drop as torn: a partial line never reads as complete. "none": the file
  // holds nothing of it; "torn": some of it stayed.
  const put = (buf: Buffer): "ok" | "none" | "torn" => {
    let off = 0;
    try { while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off); bytes += buf.length; return "ok"; }
    catch {
      fail("run journal write failed");
      try { ftruncateSync(fd, bytes); return "none"; } catch { if (off === 0) return "none"; stray = true; return "torn"; }
    }
  };
  const write = (line: Record<string, unknown>, now = false) => {
    if (!open || failed) return;
    const next = sealLine(line, seal);
    if (put(Buffer.from(`${next.text}\n`, "utf8")) === "ok") { seal = next.c; sync(now); }
  };
  const change = (value: Record<string, unknown>, label?: string, keep?: boolean): number | JournalRefusal => {
    if (!usable()) return "failed";
    let next: { text: string; c: string };
    try { next = sealLine({ t: "change", n: n + 1, change: value, ...(label ? { label } : {}), ...(keep ? { keep: true } : {}) }, seal); } catch { return "invalid"; }
    const buf = Buffer.from(`${next.text}\n`, "utf8"), at = bytes;
    if (bytes + buf.length > limit) return "full";
    if (put(buf) !== "ok") return "failed";
    sealsBefore.set(n + 1, seal); seal = next.c;
    starts.set(++n, at); lastChangeEnd = bytes;
    sync(false);
    return n;
  };
  const settle = (k: number, outcome: Exclude<RetractOutcome, "kept">): RetractOutcome => { outcomes.set(k, outcome); return outcome; };
  const retract = (k: number, counted = true, marked = counted): RetractOutcome => {
    // Already taken back: as it was then. Not a line of this journal (or one already cut back off): nothing can count it.
    const known = outcomes.get(k), at = starts.get(k);
    if (known) return known;
    if (at === undefined) return "done";
    if (aside) return settle(k, asideForGood || !counted ? "done" : "uncertain");
    if (!open) return counted ? "kept" : "done";
    // Whether the file changed for change k without that change being flushed: a retract line (whole or cut off) or a cut.
    let touched = false;
    const before = bytes, clean = !stray;
    if (!failed) {
      const next = sealLine({ t: "retract", n: k }, seal);
      const wrote = put(Buffer.from(`${next.text}\n`, "utf8"));
      if (wrote === "ok") { seal = next.c; sync(true); if (!failed) return settle(k, "done"); }
      touched = wrote !== "none";
    }
    // The retract is not safely on disk. A change recovery would not count stays off any receipt anyway. One it would
    // count is cut off if nothing but its own retract follows it and it holds no commit mark, else the file is kept
    // from recovery.
    if (!counted) return settle(k, "done");
    if (!marked && clean && k === n && lastChangeEnd === before) {
      try {
        ftruncateSync(fd, at);
        touched = true; stray = false; bytes = at; lastChangeEnd = -1; n = k - 1; starts.delete(k);
        seal = sealsBefore.get(k) ?? seal; sealsBefore.delete(k);
        fdatasyncSync(fd);
        return settle(k, "done");
      } catch { /* below */ }
    }
    if (setAside("run journal set aside: a change whose write did not happen could not be taken back")) return settle(k, "done");
    // Moved, but the move may not be on disk; or still where it was, with the file changed: either way not certain.
    return aside || touched ? settle(k, "uncertain") : "kept";
  };
  const close = (remove: boolean) => {
    if (!open) return;
    if (!remove && !failed) { clearImmediate(pending); flush(); }
    open = false; clearImmediate(pending); pending = undefined;
    try { closeSync(fd); } catch { /* already closed */ }
    if (remove) try { removeJournal(path); } catch { warn("run journal not removed"); }
  };
  write(header as unknown as Record<string, unknown>, true);
  if (failed || !self) { close(true); throw new Error("run journal not written"); }
  return {
    get path() { return path; },
    get failed() { if (open) usable(); return failed; },
    get room() { return failed || !open ? 0 : Math.max(0, limit - bytes); },
    reply: (replyId) => { if (isId(replyId)) write({ t: "reply", replyId }); },
    change,
    retract,
    child: (pid, start) => { if (isPid(pid)) write({ t: "child", pid, ...(isStart(start) ? { start } : {}) }, true); },
    receipt: (receiptId, changes) => write({ t: "receipt", receiptId, changes }, true),
    discard: () => close(true),
    keep: (ended = true) => { if (ended) write({ t: "end" }, true); close(false); },
  };
}

function validHeader(h: unknown): h is JournalHeader {
  if (!isRecord(h)) return false;
  const writer = h.v === 4 || h.v === 3 || h.v === 2 ? h.start === null || isStart(h.start) : h.v === 1 && h.start === undefined;
  return writer && h.t === "run" && typeof h.runId === "string" && RUN_ID_RE.test(h.runId) &&
    typeof h.boot === "string" && /^[a-f0-9]{32}$/.test(h.boot) && isPid(h.pid) &&
    typeof h.startedAt === "string" && !Number.isNaN(Date.parse(h.startedAt)) && Number.isSafeInteger(h.deadlineAt) &&
    isId(h.workspaceId) && isId(h.userId) && isId(h.scope) && isId(h.conversationId) && isId(h.userMessageId) &&
    (h.store === undefined || isId(h.store));
}

const SEAL_RE = /,"c":"([0-9a-f]{8})"\}$/;
/** A line's seal: the CRC-32 of the previous line's seal ("" before the header) followed by the line's JSON text. */
const checksum = (prev: string, text: string): string => crc32(`${prev}${text}`).toString(16).padStart(8, "0");
/** How a version 3 or 4 line after `prev` starts: its link to the line before it, as its first field. */
const leadOf = (prev: string) => `{"p":"${prev}",`;
function sealLine(line: Record<string, unknown>, prev: string): { text: string; c: string } {
  if (Object.hasOwn(line, "p") || Object.hasOwn(line, "c")) throw new Error("not a journal line");
  const text = JSON.stringify({ p: prev, ...line });
  if (typeof text !== "string" || !text.startsWith(leadOf(prev))) throw new Error("not a journal line");
  const c = checksum(prev, text);
  return { text: `${text.slice(0, -1)},"c":"${c}"}`, c };
}
/**
 * One version 4 journal line as this server writes it (the same form as version 3), without its newline: `{"p":"<prev>",` (the seal of the line
 * before it, "" for the header), the JSON fields of `line`, and its seal as its last field, "c", chained to `prev`.
 * Throws when `line` is not JSON. Exported for tests that write lines by hand; journalSeal gives `prev`.
 */
export function journalLine(line: Record<string, unknown>, prev = ""): string {
  return sealLine(line, prev).text;
}
/** The seal of the last whole line of `text` (one line, or a journal's whole text), "" when it has none. */
export function journalSeal(text: string): string {
  const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n").slice(0, -1);
  return SEAL_RE.exec(lines.at(-1) ?? "")?.[1] ?? "";
}
/**
 * What a whole sealed line holds, without its seal, and the seal. Null when it does not read, or its seal does not
 * chain to `prev` (the line was changed, or a line before it is missing or out of place).
 */
function openLine(raw: string | null, prev: string): { line: Record<string, unknown>; c: string } | null {
  const sealed = raw ? SEAL_RE.exec(raw) : null;
  if (!raw || !sealed) return null;
  const text = `${raw.slice(0, sealed.index)}}`;
  if (checksum(prev, text) !== sealed[1]) return null;
  let line: unknown;
  try { line = JSON.parse(text); } catch { return null; }
  return isRecord(line) ? { line, c: sealed[1]! } : null;
}
/** A whole line of a plain version 1 journal: JSON without a seal, as the first build of the journal wrote it. */
function plainLine(raw: string | null): { line: Record<string, unknown>; c: string } | null {
  if (!raw) return null;
  let line: unknown;
  try { line = JSON.parse(raw); } catch { return null; }
  return isRecord(line) && !Object.hasOwn(line, "c") ? { line, c: "" } : null;
}
/**
 * How the lines after a header read. Versions 3 and 4: sealed, each chained to the seal before it (`prev` starts as the
 * header's, `chained`) and starting with that seal (`lead`). Version 2: sealed and chained, with no lead. Version 1 as
 * a later build wrote it: each line sealed on its own (`prev` always ""). Version 1 as first written: plain JSON
 * (`prev` null).
 */
interface LineMode { prev: string | null; chained: boolean; lead: boolean }
/** A sealed line's fields without its lead, when it has the one its mode asks for ("p" equal to `prev`); else null. */
function unlead(line: Record<string, unknown>, prev: string, lead: boolean): Record<string, unknown> | null {
  if (!lead) return Object.hasOwn(line, "p") ? null : line;
  if (line.p !== prev) return null;
  const { p: _p, ...rest } = line;
  return rest;
}
/** A header line, by itself, and the mode of the lines after it. Null when it reads in no version's form. */
function headerLine(raw: string | null): { line: Record<string, unknown>; mode: LineMode } | null {
  const sealed = openLine(raw, "");
  if (sealed) {
    const v = sealed.line.v, linked = v === 3 || v === 4, line = unlead(sealed.line, "", linked);
    if (!line) return null;
    if (linked) return { line, mode: { prev: sealed.c, chained: true, lead: true } };
    if (v === 2) return { line, mode: { prev: sealed.c, chained: true, lead: false } };
    return v === 1 ? { line, mode: { prev: "", chained: false, lead: false } } : null;
  }
  const plain = plainLine(raw);
  return plain && plain.line.v === 1 && !Object.hasOwn(plain.line, "p") ? { line: plain.line, mode: { prev: null, chained: false, lead: false } } : null;
}
/** A journal's header and the mode of its other lines. Null when it is no valid header, or names another run than the file. */
function openHeader(raw: string | null, fileRun: string | null): { header: JournalHeader; mode: LineMode } | null {
  const head = headerLine(raw);
  return head && validHeader(head.line) && head.line.runId === fileRun ? { header: head.line, mode: head.mode } : null;
}
/** A whole line after the header, as its mode reads it, moving the mode's `prev` on to it when lines are chained. */
function bodyLine(raw: string | null, mode: LineMode): { line: Record<string, unknown>; c: string } | null {
  if (mode.prev === null) return plainLine(raw);
  const read = openLine(raw, mode.prev), line = read && unlead(read.line, mode.prev, mode.lead);
  if (!read || !line) return null;
  if (mode.chained) mode.prev = read.c;
  return { line, c: read.c };
}
/** The run id a journal's file name gives (`<runId>.jsonl`, set aside or not), or null. */
function runIdOfFile(path: string): string | null {
  return /^(r_[a-f0-9]{32})\.jsonl(?:\.failed)?$/.exec(basename(path))?.[1] ?? null;
}

/** How each line type starts after its lead, as this server writes it (the header starts `{"v":`). */
const LINE_STARTS = {
  change: '{"t":"change"', retract: '{"t":"retract"', child: '{"t":"child"', reply: '{"t":"reply"', receipt: '{"t":"receipt"', end: '{"t":"end"',
} as const;
type LineType = keyof typeof LINE_STARTS;
/** The line types a cut-off or unreadable line can be, judged by how it starts. None: it is not a line this server wrote. */
function couldBe(raw: string): LineType[] {
  return (Object.keys(LINE_STARTS) as LineType[]).filter((t) => LINE_STARTS[t].startsWith(raw) || raw.startsWith(LINE_STARTS[t]));
}
/** Lines whose loss never changes what a receipt holds: a cut-off one of these leaves the journal certain. */
const HARMLESS: ReadonlySet<string> = new Set<LineType>(["child", "reply", "receipt", "end"]);
const CONTROL_RE = /[\x00-\x1f\x7f]/;
/**
 * The line types a cut-off last line that is not a whole line can be, or null when it can be anything. Judged by its
 * whole text, never by how it starts alone. It must be a plain prefix of a line of this journal's version 3 or 4 form: its
 * whole lead, linking it to the last whole line (`mode.prev`), then a single opening brace, nothing closed yet, no
 * control character. No prefix of a sealed line is JSON, so one that parses was changed on disk or follows a missing
 * line. Without a lead (versions 1 and 2) a cut-off line cannot be placed after the last whole one: a whole line before
 * it may be missing, so it can be anything.
 */
function fragmentKinds(raw: string, mode: LineMode): LineType[] | null {
  try { JSON.parse(raw); return null; } catch { /* a prefix, judged below */ }
  if (!mode.lead || mode.prev === null) return null;
  const lead = leadOf(mode.prev);
  if (!raw.startsWith(lead)) return null;
  const rest = `{${raw.slice(lead.length)}`;
  if (rest.lastIndexOf("{") !== 0 || rest.includes("}") || CONTROL_RE.test(rest)) return null;
  return couldBe(rest);
}
/**
 * Whether a cut-off last line is certainly one of the HARMLESS types: it reads as such a line, seal and all, chained to
 * the last whole one, or it is a fragment (fragmentKinds) that can be no other type. Anything else may be a change or a
 * retract.
 */
function harmlessTail(raw: string, mode: LineMode): boolean {
  const whole = bodyLine(raw, { ...mode });
  if (whole) return mode.chained && typeof whole.line.t === "string" && HARMLESS.has(whole.line.t);
  const kinds = fragmentKinds(raw, mode);
  return !!kinds && kinds.length > 0 && kinds.every((t) => HARMLESS.has(t));
}
/**
 * Whether a cut-off last line that is not a whole line may be (part of) a change line, perhaps of a committed change
 * whose payload is lost with it: anything but a fragment that can only be another type.
 */
function mayBeChange(raw: string, mode: LineMode): boolean {
  const kinds = fragmentKinds(raw, mode);
  return !kinds || kinds.length === 0 || kinds.includes("change");
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/**
 * A journal's bytes as its whole lines (each ended by a newline) and its cut-off last line ("" only when the file ends
 * in a newline). This server writes only valid UTF-8 (JSON.stringify escapes lone surrogates), so a line that is not is
 * null, never read with replacement characters that would change what it says. That holds for the cut-off line too:
 * one that stops inside a character, or holds nothing but part of one, is null, never "" (no cut-off line at all).
 */
function journalLines(bytes: Buffer): { lines: Array<string | null>; tail: string | null } {
  const lines: Array<string | null> = [];
  let start = 0;
  for (let nl = bytes.indexOf(0x0a); nl >= 0; nl = bytes.indexOf(0x0a, start)) {
    lines.push(utf8(bytes.subarray(start, nl), STRICT_UTF8));
    start = nl + 1;
  }
  const rest = bytes.subarray(start);
  return { lines, tail: rest.length ? utf8(rest, STRICT_UTF8) : "" };
}
function utf8(bytes: Buffer, decoder: TextDecoder): string | null {
  try { return decoder.decode(bytes); } catch { return null; }
}

/**
 * Reads a journal. Anything after the first unreadable line is left out. Null when the header itself is unusable,
 * including a header whose run is not the one the file is named for, and for a file too big to be one. A whole line
 * that is blank, not valid UTF-8, not JSON, or (when sealed) whose seal does not match is damage: this server never
 * writes one, and in version 2 a missing or moved line breaks the chain at the next.
 */
export function readRunJournal(path: string): JournalState | null {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > MAX_JOURNAL_BYTES) return null;
  const { lines, tail } = journalLines(readFileSync(path));
  // Every line this server writes ends in a newline before the call that wrote it returns. A last line without one
  // was cut off mid-write (so its change was never confirmed to the route), even when it happens to parse.
  const cut = tail !== "";
  let header: JournalHeader | null = null, broken = false;
  const state = { replyId: null as string | null, changes: [] as JournalChange[], children: [] as JournalChild[], receipt: null as JournalState["receipt"], ended: false, retracted: [] as number[] };
  const seq = { lastN: 0 };
  const head = openHeader(lines[0] ?? null, runIdOfFile(path));
  if (!head) return null;
  header = head.header;
  for (const raw of lines.slice(1)) {
    const line = bodyLine(raw, head.mode);
    if (!line || !takeLine(state, seq, line.line)) { broken = true; break; }
  }
  const uncertain = broken || (cut && (tail === null || !harmlessTail(tail, head.mode)));
  return { header, ...state, attempts: readAttempts(path), torn: cut || broken, damaged: broken, uncertain };
}

function takeLine(s: Omit<JournalState, "header" | "torn" | "damaged" | "uncertain" | "attempts">, seq: { lastN: number }, line: Record<string, unknown>): boolean {
  switch (line.t) {
    case "reply": if (!isId(line.replyId) || s.replyId !== null) return false; s.replyId = line.replyId; return true;
    case "change":
      if (line.n !== seq.lastN + 1 || !isRecord(line.change) || (line.label !== undefined && typeof line.label !== "string") || (line.keep !== undefined && line.keep !== true)) return false;
      seq.lastN = line.n as number;
      s.changes.push({ n: seq.lastN, change: line.change, ...(typeof line.label === "string" && line.label ? { label: line.label } : {}), ...(line.keep === true ? { keep: true as const } : {}) }); return true;
    case "retract": {
      const i = s.changes.findIndex((c) => c.n === line.n);
      if (i < 0) return false;
      s.changes.splice(i, 1); s.retracted.push(line.n as number); return true;
    }
    case "child":
      if (!isPid(line.pid) || (line.start !== undefined && !isStart(line.start))) return false;
      s.children.push({ pid: line.pid, start: isStart(line.start) ? line.start : null }); return true;
    case "receipt":
      if (!isId(line.receiptId) || !Number.isSafeInteger(line.changes) || (line.changes as number) < 0) return false;
      s.receipt = { receiptId: line.receiptId, changes: line.changes as number }; return true;
    case "end": s.ended = true; return true;
    default: return false;
  }
}

/**
 * Whether a journal whose header could not be read may still be getting its header: the file is empty or its first
 * line has no newline yet, and it changed within `graceMs`. A writer writes and flushes the header before it records
 * anything, so such a file is only set aside once it is older than that. Throws when the file cannot be read.
 */
export function journalHeaderPending(path: string, now: number, graceMs: number): boolean {
  const stat = lstatSync(path);
  if (!stat.isFile() || now - stat.mtimeMs >= graceMs) return false;
  const fd = openSync(path, constants.O_RDONLY);
  try {
    const head = Buffer.alloc(Math.min(stat.size, 64 * 1024)), got = head.length ? readSync(fd, head, 0, head.length, 0) : 0;
    return !head.subarray(0, got).includes(0x0a);
  } finally { closeSync(fd); }
}

/** Journal files in the folder, oldest name order. A missing folder has none. */
export function listRunJournals(dir: string): string[] {
  try { assertJournalDir(dir); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  return readdirSync(dir).filter((name) => FILE_RE.test(name)).sort().map((name) => join(dir, name));
}

/**
 * Every change line in the folder's journals, pending and set aside, for callers that must keep what those changes
 * name (the upload sweep). Lenient on purpose: retracted changes and lines after a damaged one are included too, and a
 * file whose header cannot be read, or names no store, counts for every workspace and store. With `store`, journals
 * of another database in the folder are left out. Throws when the folder is not safe to read, and when a journal that
 * counts may hold a change it cannot read: a whole line that does not read or is of no type this server writes, a change
 * whose payload is not an object, or a cut-off last line that may be (part of) a change line: of a committed change,
 * perhaps, whose payload is lost with it (only a version 3 or 4 fragment that can be no change line is not). What it names
 * is unknown, so nothing it might name may go: the sweep then keeps every upload of that workspace until a person
 * repairs or removes the file.
 */
export function scanJournalChanges(dir: string, workspaceId?: string, store?: string): Array<Record<string, unknown>> {
  return scanJournalEvidence(dir, workspaceId, store).changes;
}

/** How scanJournalEvidence names a run: by its workspace and its id, as a commit mark does. */
export const journalRunKey = (workspaceId: string, runId: string): string => `${workspaceId}\n${runId}`;
/**
 * What scanJournalChanges reads, and for each counted journal whose header reads as its own file's, by its workspace
 * and run id (journalRunKey; a pending file and a set-aside one together), the numbers of the change lines read in it,
 * retracted ones included: so a caller can check that every commit mark still has its line. A file whose header does
 * not read names no run here.
 */
export function scanJournalEvidence(dir: string, workspaceId?: string, store?: string): { changes: Array<Record<string, unknown>>; numbers: Map<string, Set<number>> } {
  const out: Array<Record<string, unknown>> = [], numbers = new Map<string, Set<number>>();
  try { assertJournalDir(dir); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return { changes: out, numbers }; throw e; }
  for (const name of readdirSync(dir).sort()) {
    if (!FILE_RE.test(name) && !(name.endsWith(FAILED_SUFFIX) && FILE_RE.test(name.slice(0, -FAILED_SUFFIX.length)))) continue;
    const path = join(dir, name), stat = lstatSync(path);
    // Named as a journal but not one this server can read (not a plain file, or too big to be one): what it holds is
    // unknown, and so are its workspace and database, so it holds back the sweep of every one.
    if (!stat.isFile() || stat.size > MAX_JOURNAL_BYTES) throw new Error(`run journal ${name} cannot be inspected`);
    const found: Array<Record<string, unknown>> = [], seen = new Set<number>();
    const { lines: whole, tail } = journalLines(readFileSync(path)), lines = tail === "" ? whole : [...whole, tail], last = whole.length;
    let header: unknown, unreadable = false;
    // How the lines after the header read (LineMode), or not at all: a header that does not read leaves every later
    // line unknown, and the file already cannot be read.
    let mode: LineMode | undefined;
    for (const [i, raw] of lines.entries()) {
      // A whole line (one a newline ends) was written in full, so one that does not read (blank, not UTF-8, not JSON, a
      // seal that does not match) is damage, whatever it starts with: two lines run together, say, can hide a change.
      // Only the cut-off last line may be a harmless fragment, or a whole line that lost its newline.
      let line: Record<string, unknown> | null = null;
      if (i === 0) {
        const head = headerLine(raw);
        if (head) { line = head.line; mode = head.mode; }
      } else if (mode) line = bodyLine(raw, mode)?.line ?? null;
      // A cut-off header names nothing unless it opens an object of its own; a cut-off line after it may be the only
      // trace of a committed change, whose payload is lost: what that named is unknown.
      if (!line) { if (i < last || raw === null || (i === 0 ? mayCarryChange(raw) : !mode || mayBeChange(raw, mode))) unreadable = true; continue; }
      if (i === 0) { header = line; if (line.t === "run") continue; }
      if (typeof line.t !== "string" || !Object.hasOwn(LINE_STARTS, line.t)) { unreadable = true; continue; }
      if (line.t === "change") {
        if (isRecord(line.change)) found.push(line.change); else unreadable = true;
        if (Number.isSafeInteger(line.n)) seen.add(line.n as number);
      }
    }
    // A header that is not this file's own run (or does not read) cannot say whose the file is: it counts for all.
    const counts = !validHeader(header) || header.runId !== runIdOfFile(name) ||
      ((workspaceId === undefined || header.workspaceId === workspaceId) && (store === undefined || header.store === undefined || header.store === store));
    if (!counts) continue;
    if (unreadable) throw new Error(`run journal ${name} holds a change line that cannot be read`);
    out.push(...found);
    if (!validHeader(header) || header.runId !== runIdOfFile(name)) continue;
    const key = journalRunKey(header.workspaceId, header.runId), had = numbers.get(key);
    if (had) for (const n of seen) had.add(n); else numbers.set(key, seen);
  }
  return { changes: out, numbers };
}

/**
 * Whether a cut-off header (the file's only line) may hold a change payload. A payload is an object, so one that opens
 * no object after its own first brace (and holds no control character) names nothing. Anything else may.
 */
function mayCarryChange(raw: string): boolean {
  return !(raw.lastIndexOf("{") === 0 && !CONTROL_RE.test(raw));
}

const ATTEMPTS_SUFFIX = ".attempts";
const attemptsPath = (path: string) => `${path}${ATTEMPTS_SUFFIX}`;

/**
 * Counts one failed recovery attempt on a journal nobody writes any more: one byte appended to `<path>.attempts` beside
 * it. The journal's own bytes are never touched, so a cut-off last line stays exactly as it was. Throws when the byte
 * cannot be written (a full disk, say); nothing is changed then.
 */
export function noteRecoveryAttempt(path: string): void {
  const fd = openSync(attemptsPath(path), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  try { if (writeSync(fd, ".") !== 1) throw new Error("run journal attempt not written"); } finally { closeSync(fd); }
}

/** Failed recovery attempts counted beside a journal. Throws when they cannot be read. */
function readAttempts(path: string): number {
  let stat;
  try { stat = lstatSync(attemptsPath(path)); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0; throw e; }
  if (!stat.isFile()) throw new Error("run journal attempts are not a file");
  return stat.size;
}

/**
 * Takes a journal out of recovery and keeps it beside the others for a person to look at. The folder is flushed too,
 * as far as it can be, so the move survives a power loss. Returns the new path; throws when the move fails.
 */
export function setJournalAside(path: string): string {
  return moveAside(path).to;
}
/** setJournalAside, saying whether the folder flush worked (the move is on disk) as well. */
function moveAside(path: string): { to: string; synced: boolean } {
  const to = `${path}${FAILED_SUFFIX}`;
  renameSync(path, to);
  dropAttempts(path);
  return { to, synced: syncFolder(dirname(path)) };
}
function syncFolder(dir: string): boolean {
  let fd: number | undefined;
  try { fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY); fsyncSync(fd); return true; }
  catch { return false; }
  finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
}

export function removeJournal(path: string): void {
  try { unlinkSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  dropAttempts(path);
}
/** The attempt count goes with its journal; one left behind belongs to no journal and is never read. */
function dropAttempts(path: string): void { try { unlinkSync(attemptsPath(path)); } catch { /* none, or left behind */ } }
