/**
 * Ephemeral images: a search-by-image query or a chat attachment. Never an item, never an upload row, never under the
 * media root, so no media route can serve one and no library listing can see one. Bytes sit in a private folder next
 * to the database (like agent-work), indexed in memory on globalThis.
 *
 * The folder is this module's own: it carries a marker file, and each process writes only in its own subfolder
 * (`p_<pid>_<token>`, with an owner file). Nothing here ever deletes recursively. A sweep removes only files named like
 * a handle, plus the owner file and the empty subfolder of a process that is provably gone (or files past the longest
 * lifetime); anything else stays. The store refuses to start when its folder equals, contains or sits inside the media
 * root, the library (data home) or a database file, links resolved, or is a link, or is a same-named folder it did not
 * create.
 *
 * Every entry is scoped to workspace + user (the actor, whatever credential carried them: a browser session, a paired
 * extension or an assistant token of the same user resolve to the same actor) + purpose. A handle is 192 random bits.
 * An unknown, expired, foreign or wrong-purpose handle gives the same EphemeralExpired, so a caller learns nothing.
 */
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canvasDbPath, dataHome, defaultStorePath, insideReal, sniffUpload, storeMediaHome } from "@stash/data";
import type { StoreScope } from "@stash/schema";
import { inspectImage } from "@/agent-server/providers/types";

export type EphemeralPurpose = "query" | "attachment";
export interface EphemeralScope { readonly workspaceId: string; readonly userId: string }

/** One image at most this size. Below the view downscaler's input cap, so anything accepted can be shown to a model. */
export const EPHEMERAL_MAX_BYTES = 20 * 1024 * 1024;
/** All held bytes in this process. */
export const EPHEMERAL_TOTAL_BYTES = 256 * 1024 * 1024;
/** One actor's held bytes and entries. */
export const EPHEMERAL_ACTOR_BYTES = 96 * 1024 * 1024, EPHEMERAL_ACTOR_ENTRIES = 24;
export const EPHEMERAL_QUERY_TTL_MS = 15 * 60_000, EPHEMERAL_ATTACHMENT_TTL_MS = 60 * 60_000;
/** Features of an analysed query outlive its bytes, so a results page stays usable for the hour. */
export const EPHEMERAL_FEATURES_TTL_MS = 60 * 60_000;
/** Features are bounded apart from held bytes: one entry's serialized size, one actor's, and the process's. */
export const EPHEMERAL_FEATURES_ENTRY_BYTES = 256 * 1024, EPHEMERAL_FEATURES_ACTOR_BYTES = 4 * 1024 * 1024, EPHEMERAL_FEATURES_TOTAL_BYTES = 32 * 1024 * 1024;
/** Analyses in flight (decoding, feature extraction): per actor and in this process. */
export const EPHEMERAL_ACTOR_ANALYSES = 2, EPHEMERAL_TOTAL_ANALYSES = 4;
/** No file of this module lives longer than the attachment time; past this (with slack for clocks), any process may remove it. */
export const EPHEMERAL_FILE_MAX_AGE_MS = EPHEMERAL_ATTACHMENT_TTL_MS + 10 * 60_000;
export const EPHEMERAL_ROOT_MARKER = ".stash-ephemeral", EPHEMERAL_OWNER_FILE = "owner.json";
const MARKER_TEXT = "stash ephemeral images: created by apps/web/src/ephemeral/media.ts; safe to delete when no web process runs\n";
const OWN_FILE = /^i[qa]_[0-9a-f]{48}\.[a-z0-9]{2,5}$/, PROCESS_DIR = /^p_(\d{1,10})_([0-9a-f]{16})$/;
export const EPHEMERAL_MIMES = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"] as const;
const SWEEP_EVERY_MS = 60_000;
const PREFIX: Record<EphemeralPurpose, string> = { query: "iq_", attachment: "ia_" };
export const EPHEMERAL_HANDLE = /^i[qa]_[0-9a-f]{48}$/;

export interface EphemeralInfo {
  readonly handle: string; readonly purpose: EphemeralPurpose; readonly mime: string; readonly bytes: number;
  readonly width: number | null; readonly height: number | null; readonly createdAt: number; readonly expiresAt: number;
}
interface Entry extends EphemeralInfo {
  readonly workspaceId: string; readonly userId: string; readonly file: string;
  /** Bytes gone (dropped after analysis or past their time); features may still be held. */
  bytesGone: boolean; expiresAt: number; runId: string | null;
  features?: unknown; featuresExpireAt?: number; featureBytes: number;
}
interface State {
  entries: Map<string, Entry>; lastSweep: number; timer?: NodeJS.Timeout;
  /** This process's subfolder once made, and the root it sits in (a changed root starts a new one). */
  root?: string; dir?: string; token: string;
  analyses: Map<string, number>;
}

export class EphemeralExpired extends Error {
  readonly status = 410;
  constructor() { super("This image has expired or is not available. Add it again."); }
}
export class EphemeralRefused extends Error {
  constructor(message: string, readonly status: 400 | 413 | 415 | 429 | 503) { super(message); }
}
/** The one body every unknown, expired, foreign or wrong-purpose handle gets. */
export const expiredBody = () => ({ error: new EphemeralExpired().message, code: "expired" as const });

const KEY = Symbol.for("stash.ephemeral.media");
const state = (): State => ((globalThis as typeof globalThis & { [KEY]?: State })[KEY] ??= { entries: new Map(), lastSweep: 0, token: randomBytes(8).toString("hex"), analyses: new Map() });

/** Tokens of this process's earlier incarnations (a test restart): their folders count as a gone process's. */
const RETIRED = Symbol.for("stash.ephemeral.retired");
const retired = (): Set<string> => ((globalThis as typeof globalThis & { [RETIRED]?: Set<string> })[RETIRED] ??= new Set());

const unavailable = (why: string) => new EphemeralRefused(`Image search and chat images are off: ${why}`, 503);

/**
 * The private root: `ephemeral` beside the database. Throws EphemeralRefused (503) when it would overlap the media
 * root, the library or a database file (links resolved), so nothing here can ever reach stored data.
 */
export function ephemeralHome(): string {
  let root: string, media: string, library: string, dbs: string[];
  try {
    root = join(/*turbopackIgnore: true*/ dirname(defaultStorePath()), "ephemeral");
    media = storeMediaHome(); library = dataHome(); dbs = [defaultStorePath(), canvasDbPath()];
  } catch (e) { throw unavailable(e instanceof Error ? e.message : "the storage settings are invalid"); }
  const overlaps = (other: string) => insideReal(root, other) || insideReal(other, root);
  if (overlaps(media)) throw unavailable(`its folder ${root} overlaps the media folder (STASH_STORE_MEDIA); give media a folder of its own`);
  if (overlaps(library)) throw unavailable(`its folder ${root} overlaps the read-only library (STASH_DATA_HOME)`);
  if (dbs.some((db) => insideReal(root, db))) throw unavailable(`its folder ${root} holds a database file`);
  return root;
}

/** This process's own subfolder (made on first use). Tests read it; callers use handles. */
export function ephemeralDir(): string { return ensureHome(); }

function claimRoot(root: string): void {
  const marker = join(/*turbopackIgnore: true*/ root, EPHEMERAL_ROOT_MARKER);
  if (!existsSync(root)) {
    mkdirSync(dirname(root), { recursive: true });
    try { mkdirSync(root, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  }
  const st = lstatSync(root);
  if (st.isSymbolicLink() || !st.isDirectory()) throw unavailable(`${root} is a link or not a folder`);
  if (existsSync(marker)) { if (!lstatSync(marker).isFile()) throw unavailable(`${marker} is not a file`); return; }
  // A same-named folder this module did not make: adopt it only when empty, never touch what is in it.
  if (readdirSync(root).length) throw unavailable(`${root} already holds files this app did not create; move them or point STASH_DB elsewhere`);
  writeFileSync(marker, MARKER_TEXT, { mode: 0o600 });
}

function ensureHome(): string {
  const s = state(), root = ephemeralHome();
  if (s.dir && s.root === root && existsSync(s.dir)) return s.dir;
  claimRoot(root);
  let dir: string;
  for (;;) {
    dir = join(/*turbopackIgnore: true*/ root, `p_${process.pid}_${s.token}`);
    try { mkdirSync(dir, { mode: 0o700 }); break; }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (s.dir === dir && lstatSync(dir).isDirectory()) break; // ours, made before
      s.token = randomBytes(8).toString("hex");
    }
  }
  writeFileSync(join(/*turbopackIgnore: true*/ dir, EPHEMERAL_OWNER_FILE), JSON.stringify({ pid: process.pid, token: s.token, startedAt: Date.now() }), { mode: 0o600 });
  s.root = root; s.dir = dir;
  if (!s.timer) { s.timer = setInterval(() => { try { sweepEphemeral(); } catch { /* next tick */ } }, SWEEP_EVERY_MS); s.timer.unref?.(); }
  return dir;
}

/** True only when the process is provably gone (no such pid). A pid we cannot signal (EPERM) is alive. */
function processGone(pid: number): boolean {
  if (!(pid > 1)) return false;
  try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** Removes `name` in `dir` only when it is a plain file named like a handle (never a link, never a folder). */
function removeOwnFile(dir: string, name: string, olderThan?: number): boolean {
  if (!OWN_FILE.test(name)) return false;
  const f = join(/*turbopackIgnore: true*/ dir, name);
  try {
    const st = lstatSync(f);
    if (!st.isFile() || (olderThan !== undefined && st.mtimeMs >= olderThan)) return false;
    unlinkSync(f); return true;
  } catch { return false; }
}

/** Another process's subfolder: all of it when that process is gone, else only files past the longest lifetime. */
function sweepOther(root: string, name: string, now: number): number {
  const m = PROCESS_DIR.exec(name), dir = join(/*turbopackIgnore: true*/ root, name);
  if (!m) return 0;
  try { if (!lstatSync(dir).isDirectory()) return 0; } catch { return 0; }
  let owner: { pid?: unknown; token?: unknown } | null = null;
  try { owner = JSON.parse(readFileSync(join(/*turbopackIgnore: true*/ dir, EPHEMERAL_OWNER_FILE), "utf8")); } catch { owner = null; }
  const pid = Number(m[1]), token = m[2]!;
  const gone = owner !== null && owner.pid === pid && owner.token === token && (processGone(pid) || (pid === process.pid && retired().has(token)));
  let removed = 0;
  for (const f of readdirSync(dir)) if (removeOwnFile(dir, f, gone ? undefined : now - EPHEMERAL_FILE_MAX_AGE_MS)) removed++;
  if (gone) {
    const left = readdirSync(dir);
    if (left.length === 1 && left[0] === EPHEMERAL_OWNER_FILE) {
      try { unlinkSync(join(/*turbopackIgnore: true*/ dir, EPHEMERAL_OWNER_FILE)); rmdirSync(dir); } catch { /* a racing sweep took it */ }
    }
  }
  return removed;
}

const removeFile = (e: Entry) => { if (!e.bytesGone) { e.bytesGone = true; rmSync(e.file, { force: true }); } };
const drop = (e: Entry) => { removeFile(e); state().entries.delete(e.handle); };
const live = (e: Entry, now: number) => !e.bytesGone && e.expiresAt > now;
const featuresLive = (e: Entry, now: number) => e.features !== undefined && (e.featuresExpireAt ?? 0) > now;

/**
 * Startup and periodic cleanup: expired bytes go, entries with nothing left go, handle-named files of this process no
 * entry names go, and other processes' folders are swept as above. Safe as the first call in a process (web startup
 * runs it before serving); every use also runs it now and then. Throws EphemeralRefused when the folder is unsafe.
 */
export function sweepEphemeral(now = Date.now()): { removed: number } {
  const s = state(), dir = ensureHome(), root = s.root!;
  s.lastSweep = now;
  let removed = 0;
  for (const e of [...s.entries.values()]) {
    if (!e.bytesGone && e.expiresAt <= now) { removeFile(e); removed++; }
    if (e.bytesGone && !featuresLive(e, now)) { s.entries.delete(e.handle); }
  }
  const known = new Set([...s.entries.values()].filter((e) => !e.bytesGone).map((e) => e.file));
  for (const name of readdirSync(dir)) if (!known.has(join(/*turbopackIgnore: true*/ dir, name)) && removeOwnFile(dir, name)) removed++;
  for (const name of readdirSync(root)) if (join(/*turbopackIgnore: true*/ root, name) !== dir) removed += sweepOther(root, name, now);
  return { removed };
}
const sweepSometimes = (now: number) => { const s = state(); if (!s.dir || now - s.lastSweep >= SWEEP_EVERY_MS) sweepEphemeral(now); };

const actorOf = (scope: EphemeralScope) => ({ workspaceId: scope.workspaceId, userId: scope.userId });
function find(scope: EphemeralScope, handle: unknown, purpose: EphemeralPurpose, _now?: number): Entry {
  if (typeof handle !== "string" || !EPHEMERAL_HANDLE.test(handle) || !handle.startsWith(PREFIX[purpose])) throw new EphemeralExpired();
  const e = state().entries.get(handle);
  if (!e || e.purpose !== purpose || e.workspaceId !== scope.workspaceId || e.userId !== scope.userId) throw new EphemeralExpired();
  return e;
}
const info = (e: Entry): EphemeralInfo => ({ handle: e.handle, purpose: e.purpose, mime: e.mime, bytes: e.bytes, width: e.width, height: e.height, createdAt: e.createdAt, expiresAt: e.expiresAt });

const sameActor = (scope: EphemeralScope) => (e: Entry) => e.workspaceId === scope.workspaceId && e.userId === scope.userId;
const heldBytes = (l: Iterable<Entry>) => { let n = 0; for (const e of l) if (!e.bytesGone) n += e.bytes; return n; };
const featureBytes = (l: Iterable<Entry>) => { let n = 0; for (const e of l) n += e.featureBytes; return n; };
const dropFeatures = (e: Entry) => { e.features = undefined; e.featuresExpireAt = undefined; e.featureBytes = 0; if (e.bytesGone) state().entries.delete(e.handle); };

/**
 * Room for one more entry of `bytes` for this actor. Every entry counts toward the entry limit, features-only ones
 * included; held bytes count toward the byte caps. Free (unbound) entries make way, oldest first, as whole entries:
 * features-only ones of any purpose for the entry count (a finished search never blocks "Ask" or a chat image), then
 * held ones of the same purpose for the count or the bytes.
 */
function makeRoom(scope: EphemeralScope, purpose: EphemeralPurpose, bytes: number) {
  const s = state(), mine = () => [...s.entries.values()].filter(sameActor(scope));
  const byAge = (a: Entry, b: Entry) => a.createdAt - b.createdAt;
  const featuresOnly = mine().filter((x) => x.bytesGone && !x.runId).sort(byAge);
  const samePurpose = mine().filter((x) => !x.bytesGone && x.purpose === purpose && !x.runId).sort(byAge);
  // Features-only entries hold no bytes, so they make way only for the entry count, never for the byte cap.
  for (const e of featuresOnly) { if (mine().length < EPHEMERAL_ACTOR_ENTRIES) break; drop(e); }
  for (const e of samePurpose) {
    if (mine().length < EPHEMERAL_ACTOR_ENTRIES && heldBytes(mine()) + bytes <= EPHEMERAL_ACTOR_BYTES) break;
    drop(e);
  }
  if (mine().length >= EPHEMERAL_ACTOR_ENTRIES || heldBytes(mine()) + bytes > EPHEMERAL_ACTOR_BYTES)
    throw new EphemeralRefused("You are holding too many images right now. Remove one or wait a few minutes.", 429);
  if (heldBytes(s.entries.values()) + bytes > EPHEMERAL_TOTAL_BYTES) throw new EphemeralRefused("The server is holding too many images right now. Try again in a few minutes.", 503);
}

function newHandle(purpose: EphemeralPurpose): string {
  for (;;) { const h = PREFIX[purpose] + randomBytes(24).toString("hex"); if (!state().entries.has(h)) return h; }
}

/** Checks image bytes as an upload would (sniffed, images only) without storing anything. */
export function checkEphemeralImage(bytes: Uint8Array): { mime: string; ext: string; width: number | null; height: number | null } {
  if (!bytes.length) throw new EphemeralRefused("empty file", 400);
  if (bytes.length > EPHEMERAL_MAX_BYTES) throw new EphemeralRefused(`image too large (at most ${EPHEMERAL_MAX_BYTES / 1024 / 1024} MB)`, 413);
  const type = sniffUpload(bytes);
  if (!type || type.kind !== "image" || !(EPHEMERAL_MIMES as readonly string[]).includes(type.mime)) throw new EphemeralRefused("only jpg, png, webp, gif and avif images", 415);
  const dims = inspectImage(bytes);
  return { mime: type.mime, ext: type.ext, width: dims?.width ?? null, height: dims?.height ?? null };
}

function write(scope: EphemeralScope, purpose: EphemeralPurpose, bytes: Uint8Array, now: number, from?: Entry): Entry {
  const home = ensureHome();
  const checked = from ? { mime: from.mime, ext: from.file.split(".").pop()!, width: from.width, height: from.height } : checkEphemeralImage(bytes);
  makeRoom(scope, purpose, bytes.length);
  const handle = newHandle(purpose), file = join(home, `${handle}.${checked.ext}`);
  const fd = openSync(file, "wx", 0o600);
  try { writeFileSync(fd, bytes); } catch (e) { closeSync(fd); rmSync(file, { force: true }); throw e; }
  closeSync(fd);
  const ttl = purpose === "query" ? EPHEMERAL_QUERY_TTL_MS : EPHEMERAL_ATTACHMENT_TTL_MS;
  const e: Entry = { handle, purpose, mime: checked.mime, bytes: bytes.length, width: checked.width, height: checked.height, createdAt: now, expiresAt: now + ttl, ...actorOf(scope), file, bytesGone: false, runId: null, featureBytes: 0 };
  state().entries.set(handle, e);
  return e;
}

/** Holds a new image. Throws EphemeralRefused (bad type, too large, over a cap). */
export function putEphemeral(scope: EphemeralScope, purpose: EphemeralPurpose, bytes: Uint8Array, now = Date.now()): EphemeralInfo {
  sweepSometimes(now);
  return info(write(scope, purpose, bytes, now));
}

/** The held image's metadata. Throws EphemeralExpired. */
export function ephemeralInfo(scope: EphemeralScope, handle: unknown, purpose: EphemeralPurpose, now = Date.now()): EphemeralInfo {
  const e = find(scope, handle, purpose, now);
  if (!live(e, now)) throw new EphemeralExpired();
  return info(e);
}

/** The held image's bytes. Throws EphemeralExpired. */
export function readEphemeral(scope: EphemeralScope, handle: unknown, purpose: EphemeralPurpose, now = Date.now()): EphemeralInfo & { data: Uint8Array } {
  const e = find(scope, handle, purpose, now);
  if (!live(e, now)) throw new EphemeralExpired();
  let data: Uint8Array;
  try { data = new Uint8Array(readFileSync(e.file)); } catch { removeFile(e); throw new EphemeralExpired(); }
  return { ...info(e), data };
}

/**
 * A path to the held file, valid while the entry lives, for a tool that reads a file (ffmpeg, sips). Do not keep it:
 * the file may go at any time after the entry expires. Throws EphemeralExpired.
 */
export function ephemeralFile(scope: EphemeralScope, handle: unknown, purpose: EphemeralPurpose, now = Date.now()): string {
  const e = find(scope, handle, purpose, now);
  if (!live(e, now) || !existsSync(e.file)) throw new EphemeralExpired();
  return e.file;
}

/**
 * Stores analysis features (JSON-serializable, opaque to this module) on a query handle until
 * EPHEMERAL_FEATURES_TTL_MS. The bytes stay for the query's own time, so "Ask" still works. Features are bounded
 * apart from bytes: one entry's size (413), then the actor's oldest features make way (429 if they cannot), then the
 * process total (503). Throws EphemeralExpired if the bytes are already gone.
 */
export function setQueryFeatures(scope: EphemeralScope, handle: unknown, features: unknown, nowOrLegacy: number | { dropBytes?: boolean } = Date.now()): void {
  // An options object here is an older caller's ({ dropBytes }); it is ignored, as the bytes now stay (F15).
  const now = typeof nowOrLegacy === "number" ? nowOrLegacy : Date.now();
  const e = find(scope, handle, "query", now);
  if (!live(e, now)) throw new EphemeralExpired();
  let size: number;
  try { size = Buffer.byteLength(JSON.stringify(features) ?? "null"); } catch { throw new EphemeralRefused("image features must be plain data", 400); }
  if (size > EPHEMERAL_FEATURES_ENTRY_BYTES) throw new EphemeralRefused("image features are too large", 413);
  const s = state(), others = () => [...s.entries.values()].filter((x) => x !== e && sameActor(scope)(x) && x.featureBytes > 0);
  for (const old of others().sort((a, b) => (a.featuresExpireAt ?? 0) - (b.featuresExpireAt ?? 0))) {
    if (featureBytes(others()) + size <= EPHEMERAL_FEATURES_ACTOR_BYTES) break;
    dropFeatures(old);
  }
  if (featureBytes(others()) + size > EPHEMERAL_FEATURES_ACTOR_BYTES) throw new EphemeralRefused("You have too many image searches open. Wait a few minutes.", 429);
  if (featureBytes(s.entries.values()) - e.featureBytes + size > EPHEMERAL_FEATURES_TOTAL_BYTES) throw new EphemeralRefused("The server is holding too many image searches right now. Try again in a few minutes.", 503);
  e.features = features; e.featuresExpireAt = now + EPHEMERAL_FEATURES_TTL_MS; e.featureBytes = size;
}

/**
 * Claims one analysis slot for a live query image (decode and feature work is costly): at most
 * EPHEMERAL_ACTOR_ANALYSES per actor (429) and EPHEMERAL_TOTAL_ANALYSES in this process (503). Call `release` when the
 * analysis ends, in a finally; a second release is a no-op. Throws EphemeralExpired for a handle that is not live.
 */
export function beginQueryAnalysis(scope: EphemeralScope, handle: unknown, now = Date.now()): { release(): void } {
  const e = find(scope, handle, "query", now);
  if (!live(e, now)) throw new EphemeralExpired();
  const s = state(), key = `${scope.workspaceId}\u0000${scope.userId}`;
  let total = 0; for (const n of s.analyses.values()) total += n;
  if ((s.analyses.get(key) ?? 0) >= EPHEMERAL_ACTOR_ANALYSES) throw new EphemeralRefused("Your earlier image searches are still running. Try again in a moment.", 429);
  if (total >= EPHEMERAL_TOTAL_ANALYSES) throw new EphemeralRefused("The server is busy with other image searches. Try again in a moment.", 503);
  s.analyses.set(key, (s.analyses.get(key) ?? 0) + 1);
  let done = false;
  return {
    release() {
      if (done) return; done = true;
      const st = state(), n = (st.analyses.get(key) ?? 1) - 1;
      if (n > 0) st.analyses.set(key, n); else st.analyses.delete(key);
    },
  };
}

/** Features stored on a query handle, or null when none were stored yet. Throws EphemeralExpired when nothing is held. */
export function queryFeatures(scope: EphemeralScope, handle: unknown, now = Date.now()): unknown {
  const e = find(scope, handle, "query", now);
  if (featuresLive(e, now)) return e.features;
  if (live(e, now)) return null;
  throw new EphemeralExpired();
}

/** "Ask": a still-valid query image becomes a new chat attachment (its own handle and time). The query stays. */
export function promoteQueryToAttachment(scope: EphemeralScope, queryHandle: unknown, now = Date.now()): EphemeralInfo {
  sweepSometimes(now);
  const q = readEphemeral(scope, queryHandle, "query", now), from = find(scope, queryHandle, "query", now);
  return info(write(scope, "attachment", q.data, now, from));
}

/** Removes a held image now. Quiet when it is already gone. A run's bound attachment stays until the run ends. */
export function removeEphemeral(scope: EphemeralScope, handle: unknown, purpose: EphemeralPurpose): boolean {
  try { const e = find(scope, handle, purpose, Date.now()); if (e.runId) return false; drop(e); return true; } catch { return false; }
}

/**
 * Binds attachments to a run before it starts: each must be this actor's, live and unbound (no handle rides two runs).
 * All or none: on a refusal nothing is bound. Released with releaseRunAttachments when the run ends.
 */
export function bindAttachments(scope: StoreScope | EphemeralScope, handles: readonly string[], runId: string, now = Date.now()): EphemeralInfo[] {
  const entries = handles.map((h) => {
    const e = find(scope, h, "attachment", now);
    if (!live(e, now) || (e.runId && e.runId !== runId)) throw new EphemeralExpired();
    return e;
  });
  if (new Set(handles).size !== handles.length) throw new EphemeralRefused("the same image is attached twice", 400);
  for (const e of entries) e.runId = runId;
  return entries.map(info);
}

/** A bound attachment's bytes for its run only. Throws EphemeralExpired. */
export function readRunAttachment(scope: EphemeralScope, handle: string, runId: string, now = Date.now()): EphemeralInfo & { data: Uint8Array; file: string } {
  const e = find(scope, handle, "attachment", now);
  if (e.runId !== runId) throw new EphemeralExpired();
  const r = readEphemeral(scope, handle, "attachment", now);
  return { ...r, file: e.file };
}

/** The run ended: its attachments go (bytes and entries). */
export function releaseRunAttachments(runId: string): number {
  let n = 0;
  for (const e of [...state().entries.values()]) if (e.runId === runId) { drop(e); n++; }
  return n;
}

/** Tests: entry count, held bytes and feature bytes. */
export function ephemeralStats(): { entries: number; heldBytes: number; featureBytes: number } {
  const all = [...state().entries.values()];
  return { entries: all.length, heldBytes: heldBytes(all), featureBytes: featureBytes(all) };
}
/** Tests: forget everything as a restart would (the next sweep removes the old incarnation's subfolder). */
export function resetEphemeralForTests(): void {
  const s = state();
  clearInterval(s.timer);
  retired().add(s.token);
  (globalThis as typeof globalThis & { [KEY]?: State })[KEY] = undefined;
}
