/**
 * Ephemeral images: a search-by-image query or a chat attachment. Never an item, never an upload row, never under the
 * media root, so no media route can serve one and no library listing can see one. Bytes sit in a private folder next
 * to the database (like agent-work), indexed in memory on globalThis. A restart forgets the index, so the first use in a
 * process empties the folder: nothing outlives the process that took it.
 *
 * Every entry is scoped to workspace + user (the actor, whatever credential carried them: a browser session, a paired
 * extension or an assistant token of the same user resolve to the same actor) + purpose. A handle is 192 random bits.
 * An unknown, expired, foreign or wrong-purpose handle gives the same EphemeralExpired, so a caller learns nothing.
 */
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertOutsideDataHome, defaultStorePath, sniffUpload } from "@stash/data";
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
  features?: unknown; featuresExpireAt?: number;
}
interface State { entries: Map<string, Entry>; wiped: boolean; lastSweep: number; timer?: NodeJS.Timeout }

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
const state = (): State => ((globalThis as typeof globalThis & { [KEY]?: State })[KEY] ??= { entries: new Map(), wiped: false, lastSweep: 0 });

/** The private folder. Outside the media root (never served) and outside the read-only data home. */
export function ephemeralHome(): string {
  return assertOutsideDataHome(join(/*turbopackIgnore: true*/ dirname(defaultStorePath()), "ephemeral"), "ephemeral media folder");
}

function ensureHome(): string {
  const s = state(), home = ephemeralHome();
  if (!s.wiped) {
    // First use in this process: whatever is on disk belongs to an earlier process and is never valid again.
    rmSync(home, { recursive: true, force: true });
    s.wiped = true;
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (lstatSync(home).isSymbolicLink()) throw new Error("ephemeral media folder is a link");
  if (!s.timer) { s.timer = setInterval(() => { try { sweepEphemeral(); } catch { /* next tick */ } }, SWEEP_EVERY_MS); s.timer.unref?.(); }
  return home;
}

const removeFile = (e: Entry) => { if (!e.bytesGone) { e.bytesGone = true; rmSync(e.file, { force: true }); } };
const drop = (e: Entry) => { removeFile(e); state().entries.delete(e.handle); };
const live = (e: Entry, now: number) => !e.bytesGone && e.expiresAt > now;
const featuresLive = (e: Entry, now: number) => e.features !== undefined && (e.featuresExpireAt ?? 0) > now;

/**
 * Startup and periodic cleanup: expired bytes go, entries with nothing left go, and files no entry names go. The first
 * call in a process empties the folder. Exported so web startup can run it before serving; every use also runs it.
 */
export function sweepEphemeral(now = Date.now()): { removed: number } {
  const s = state();
  ensureHome();
  s.lastSweep = now;
  let removed = 0;
  for (const e of [...s.entries.values()]) {
    if (!e.bytesGone && e.expiresAt <= now) { removeFile(e); removed++; }
    if (e.bytesGone && !featuresLive(e, now)) { s.entries.delete(e.handle); }
  }
  const home = ephemeralHome(), known = new Set([...s.entries.values()].filter((e) => !e.bytesGone).map((e) => e.file));
  if (existsSync(home)) for (const name of readdirSync(home)) { const f = join(home, name); if (!known.has(f)) { rmSync(f, { recursive: true, force: true }); removed++; } }
  return { removed };
}
const sweepSometimes = (now: number) => { if (now - state().lastSweep >= SWEEP_EVERY_MS || !state().wiped) sweepEphemeral(now); };

const actorOf = (scope: EphemeralScope) => ({ workspaceId: scope.workspaceId, userId: scope.userId });
function find(scope: EphemeralScope, handle: unknown, purpose: EphemeralPurpose, _now?: number): Entry {
  if (typeof handle !== "string" || !EPHEMERAL_HANDLE.test(handle) || !handle.startsWith(PREFIX[purpose])) throw new EphemeralExpired();
  const e = state().entries.get(handle);
  if (!e || e.purpose !== purpose || e.workspaceId !== scope.workspaceId || e.userId !== scope.userId) throw new EphemeralExpired();
  return e;
}
const info = (e: Entry): EphemeralInfo => ({ handle: e.handle, purpose: e.purpose, mime: e.mime, bytes: e.bytes, width: e.width, height: e.height, createdAt: e.createdAt, expiresAt: e.expiresAt });

/** Room for `bytes` more for this actor: their oldest free (unbound) entries of the same purpose make way first. */
function makeRoom(scope: EphemeralScope, purpose: EphemeralPurpose, bytes: number, now: number) {
  const s = state(), held = () => [...s.entries.values()].filter((e) => !e.bytesGone);
  const mine = () => held().filter((e) => e.workspaceId === scope.workspaceId && e.userId === scope.userId);
  const sum = (l: Entry[]) => l.reduce((n, e) => n + e.bytes, 0);
  for (const e of mine().filter((x) => x.purpose === purpose && !x.runId).sort((a, b) => a.createdAt - b.createdAt)) {
    if (mine().length < EPHEMERAL_ACTOR_ENTRIES && sum(mine()) + bytes <= EPHEMERAL_ACTOR_BYTES) break;
    removeFile(e);
    if (!featuresLive(e, now)) s.entries.delete(e.handle);
  }
  if (mine().length >= EPHEMERAL_ACTOR_ENTRIES || sum(mine()) + bytes > EPHEMERAL_ACTOR_BYTES)
    throw new EphemeralRefused("You are holding too many images right now. Remove one or wait a few minutes.", 429);
  if (sum(held()) + bytes > EPHEMERAL_TOTAL_BYTES) throw new EphemeralRefused("The server is holding too many images right now. Try again in a few minutes.", 503);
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
  makeRoom(scope, purpose, bytes.length, now);
  const handle = newHandle(purpose), file = join(home, `${handle}.${checked.ext}`);
  const fd = openSync(file, "wx", 0o600);
  try { writeFileSync(fd, bytes); } catch (e) { closeSync(fd); rmSync(file, { force: true }); throw e; }
  closeSync(fd);
  const ttl = purpose === "query" ? EPHEMERAL_QUERY_TTL_MS : EPHEMERAL_ATTACHMENT_TTL_MS;
  const e: Entry = { handle, purpose, mime: checked.mime, bytes: bytes.length, width: checked.width, height: checked.height, createdAt: now, expiresAt: now + ttl, ...actorOf(scope), file, bytesGone: false, runId: null };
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
 * Stores analysis features on a query handle (opaque to this module). With `dropBytes`, the raw bytes go now and only
 * the features stay, until EPHEMERAL_FEATURES_TTL_MS. Throws EphemeralExpired if the bytes are already gone.
 */
export function setQueryFeatures(scope: EphemeralScope, handle: unknown, features: unknown, opts: { dropBytes?: boolean } = {}, now = Date.now()): void {
  const e = find(scope, handle, "query", now);
  if (!live(e, now)) throw new EphemeralExpired();
  e.features = features; e.featuresExpireAt = now + EPHEMERAL_FEATURES_TTL_MS;
  if (opts.dropBytes) removeFile(e);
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

/** Unbinds a refused start's attachments so the user can send them again. */
export function unbindAttachments(runId: string): void {
  for (const e of state().entries.values()) if (e.runId === runId) e.runId = null;
}

/** Tests: held entry count and bytes. */
export function ephemeralStats(): { entries: number; heldBytes: number } {
  const held = [...state().entries.values()].filter((e) => !e.bytesGone);
  return { entries: state().entries.size, heldBytes: held.reduce((n, e) => n + e.bytes, 0) };
}
/** Tests: forget everything as a restart would (the next use empties the folder). */
export function resetEphemeralForTests(): void {
  const s = state();
  clearInterval(s.timer);
  (globalThis as typeof globalThis & { [KEY]?: State })[KEY] = undefined;
}
