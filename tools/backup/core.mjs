/**
 * Backup and restore of every store the app keeps: stash.db, canvas.db, the media store with its layout marker, the agent
 * run journals beside stash.db and, when asked, the read-only library. architecture/verification.md has the steps.
 *
 * A backup folder holds files/ (exactly what a restore writes), manifest.json and manifest.sha256. It is built under a
 * name ending in .partial and gets its real name last, so a folder without that ending and with a matching manifest is
 * a finished one.
 */
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, futimesSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { assertOutsideDataHome, dataHome } from "../../packages/data/src/config.ts";
import { STORE_PHASE_VERSION } from "../../packages/data/src/workspace-schema.ts";
import { contentDigest, verifyBackup } from "../switch/core.mjs";
import { namedFiles, registeredUploads } from "./references.mjs";

export const FORMAT = "stash-backup-v1", UNFINISHED = ".partial";
const FILES = "files", MANIFEST = "manifest.json", SEAL = "manifest.sha256";
const DB = "stash.db", CANVAS = "canvas.db", STORE = "store", JOURNALS = "agent-run-journal", LIBRARY = "library";
const MARKER = "store/workspaces/.stash-store-layout", PERSONAL_DIR = "store/workspaces/personal", LIBRARY_INDEX = "library/library.json", IN_UPLOADS = /^store\/workspaces\/[^/]+\/uploads\//;
/** Names the app uses only while it writes a file. One that disappears during the copy was renamed or thrown away. */
const TEMPORARY = /(?:^|\/)(?:\.(?!stash-store-layout$)[^/]*|stage-[0-9a-f-]{36}|[^/]*\.tmp)(?:\/|$)/;
const ROUNDS = 5, COPY_TRIES = 3, PIN_TRIES = 1000;

export class BackupError extends Error {
  /** @param {string} message @param {{ missing?: { path: string, by: string }[] }} [more] */
  constructor(message, more = {}) { super(message); this.name = "BackupError"; Object.assign(this, more); }
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const inside = (path, dir) => path === dir || path.startsWith(dir + sep);
const few = (paths) => paths.slice(0, 10).join(", ") + (paths.length > 10 ? ` and ${paths.length - 10} more` : "");
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const sameFile = (a, b) => a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
function sync(path) { const fd = openSync(path, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } }

/** A full path without the slash that shell completion adds to a folder. */
function fullPath(given, option) {
  const path = typeof given === "string" ? given.replace(/(?<=[^/])\/+$/, "") : "";
  if (!isAbsolute(path) || resolve(path) !== path) throw new BackupError(`${option} must be given as a full path`);
  return path;
}

function sourcePath(given, option, kind) {
  const path = fullPath(given, option);
  let real, info;
  // The native form also gives a folder the one spelling it has on a disk that ignores upper and lower case.
  try { real = realpathSync.native(path); info = lstatSync(real); } catch { throw new BackupError(`${option}: ${path} does not exist`); }
  if (kind === "file" ? !info.isFile() : !info.isDirectory()) throw new BackupError(`${option}: ${path} is not a ${kind}`);
  return real;
}

/** Refuses a folder in the read-only library, also when the two paths spell one folder differently, as they can on a Mac. */
function outsideLibrary(real, option) {
  assertOutsideDataHome(real, option);
  let home;
  try { home = realpathSync.native(dataHome()); } catch { return; } // no such folder, so nothing is inside it
  if (inside(real, home)) throw new BackupError(`${option} (${real}) is inside the read-only data home ${home}`);
}

/** Files and folders under `root`, as relative paths. What disappears during the walk is left out; a link is refused. */
function listTree(root, skip = []) {
  const files = [], folders = [];
  (function visit(rel) {
    let names;
    try { names = readdirSync(join(root, rel)).sort(); } catch (e) { if (rel && e.code === "ENOENT") return; throw e; }
    if (rel) folders.push(rel);
    for (const name of names) {
      const path = rel ? `${rel}/${name}` : name;
      if (name === ".DS_Store" || skip.includes(path)) continue; // Finder makes these in any folder it shows
      const info = lstatSync(join(root, path), { throwIfNoEntry: false });
      if (info?.isDirectory()) visit(path);
      else if (info?.isFile()) files.push(path);
      else if (info) throw new BackupError(`${join(root, path)} is a link or a special file, which a backup never follows`);
    }
  })("");
  return { files, folders };
}

function asDestinationError(e) {
  if (e && typeof e === "object") e.backupDestination = true;
  return e;
}

/** Reads `from` once, writing `to` when given, and returns the size and hash of the bytes it read. */
function readThrough(from, to, flags = "wx", mtimeMs) {
  const src = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW);
  let dst;
  try {
    const before = fstatSync(src), hash = createHash("sha256"), buffer = Buffer.allocUnsafe(1024 * 1024);
    if (to) { try { dst = openSync(to, flags, 0o600); } catch (e) { throw asDestinationError(e); } }
    let bytes = 0;
    for (let n; (n = readSync(src, buffer, 0, buffer.length, null)) > 0; bytes += n) {
      hash.update(buffer.subarray(0, n));
      if (to) {
        try { for (let done = 0; done < n;) done += writeSync(dst, buffer, done, n - done); }
        catch (e) { throw asDestinationError(e); }
      }
    }
    const time = mtimeMs ?? before.mtimeMs;
    // The app tells pictures it has already described by size and whole millisecond. The middle of it survives rounding.
    if (to) {
      try { const s = (Math.floor(time) + 0.5) / 1000; futimesSync(dst, s, s); fsyncSync(dst); }
      catch (e) { throw asDestinationError(e); }
    }
    return { bytes, sha256: hash.digest("hex"), mtimeMs: time, source: before, settled: sameFile(before, fstatSync(src)) && bytes === before.size };
  } finally { closeSync(src); if (dst !== undefined) closeSync(dst); }
}

const reader = (path) => new DatabaseSync(path, { readOnly: true, timeout: 5000 });

/**
 * Holds one read snapshot of each database, taken at one moment: when canvas.db did not change while both snapshots
 * were opened, the pair is a state the app was really in. Nothing is locked: in WAL mode, which the app uses for both,
 * it goes on writing while the snapshots are held.
 */
async function pinTogether(db, canvas, at) {
  const open = [], add = (path) => { const c = reader(path); open.push(c); return c; };
  try {
    const watch = add(canvas), pins = { [DB]: add(db), [CANVAS]: add(canvas) };
    const version = () => watch.prepare("PRAGMA data_version").get().data_version;
    for (let i = 0; i < PIN_TRIES; i++) {
      const before = version();
      for (const name of [CANVAS, DB]) { pins[name].exec("BEGIN"); pins[name].prepare("SELECT count(*) FROM sqlite_schema").get(); await at("pinned", name); }
      if (version() === before) { watch.close(); return pins; }
      for (const pin of Object.values(pins)) pin.exec("ROLLBACK");
      await pause(5);
    }
    throw new BackupError("canvas.db was written without a pause; try again");
  } catch (e) { for (const c of open) if (c.isOpen) c.close(); throw e; }
}

/** Copies both databases into `files`, each proven equal to its snapshot, and returns their digests. */
async function copyDatabases(db, canvas, files, at) {
  const pins = await pinTogether(db, canvas, at), digests = {};
  try {
    for (const [name, pin] of Object.entries(pins)) {
      const to = join(files, name);
      rmSync(to, { force: true });
      digests[name] = contentDigest(pin);
      await backup(pin, to);
      pin.close();
    }
  } finally { for (const pin of Object.values(pins)) if (pin.isOpen) pin.close(); }
  for (const name of Object.keys(digests)) {
    const to = join(files, name), copy = new DatabaseSync(to);
    try { copy.exec("PRAGMA journal_mode=DELETE"); } finally { copy.close(); } // one plain file, with no -wal beside it
    chmodSync(to, 0o600);
    verifyBackup(to, digests[name]);
    sync(to);
  }
  return digests;
}

/** The marker and workspace layout in the media store must match stash.db, or the app will not open the pair. */
function requireSameStore(dbPath, storeDir) {
  const db = reader(dbPath);
  let receipt;
  try { receipt = db.prepare("SELECT receipt_digest d FROM schema_migrations WHERE version=?").get(STORE_PHASE_VERSION)?.d; } finally { db.close(); }
  const personalPath = join(storeDir, "workspaces", "personal");
  const markerPath = join(storeDir, "workspaces", ".stash-store-layout");
  const personal = lstatSync(personalPath, { throwIfNoEntry: false });
  if (!personal?.isDirectory() || personal.isSymbolicLink()) {
    throw new BackupError("the media store is missing its workspaces/personal folder");
  }
  const markerInfo = lstatSync(markerPath, { throwIfNoEntry: false });
  let marker = null;
  if (markerInfo?.isFile() && !markerInfo.isSymbolicLink()) {
    try { marker = readFileSync(markerPath, "utf8"); } catch { /* reported below */ }
  }
  if (!receipt || marker !== receipt) throw new BackupError("the media store does not belong to this stash.db (its layout marker is missing or different)");
}

/** Copies what changed in the source folders since the last round. Uploads without a row in the database copy stay out. */
function copyTrees(trees, files, staged, registered, known) {
  const seen = new Set(), walked = new Map(), busy = new Set(), folders = new Set(), leftOut = [];
  for (const { name, root, skip } of trees) {
    if (!existsSync(root)) continue;
    const found = listTree(root, skip);
    for (const rel of skip ?? []) if (existsSync(join(root, rel))) leftOut.push({ path: `${name}/${rel}`, why: "it is version history, which the app never reads" });
    for (const folder of [name, ...found.folders.map((f) => `${name}/${f}`)]) folders.add(folder);
    for (const rel of found.files) {
      const path = `${name}/${rel}`, from = join(root, rel), to = join(files, path);
      if (IN_UPLOADS.test(path) && !registered.has(path)) { leftOut.push({ path, why: "stash.db had no row for it when it was copied" }); continue; }
      walked.set(path, from);
      try {
        const old = staged.get(path);
        if (old && sameFile(old.source, lstatSync(from))) { seen.add(path); continue; }
        try { mkdirSync(dirname(to), { recursive: true, mode: 0o700 }); } catch (e) { throw asDestinationError(e); }
        let copy;
        for (let i = 0; i < COPY_TRIES && !copy?.settled; i++) copy = readThrough(from, to, "w");
        if (copy.settled) { staged.set(path, copy); seen.add(path); }
        else { staged.delete(path); rmSync(to); busy.add(path); leftOut.push({ path, why: "it was still being written" }); }
      } catch (e) {
        if (e.backupDestination) throw new BackupError(`${path} could not be written to the backup: ${e.message}`);
        if (e.code === "ENOENT") continue; // deleted since the walk; the caller decides whether that matters
        if (!known.has(path)) throw new BackupError(`${path} could not be copied: ${e.message}`);
        staged.delete(path); rmSync(to, { force: true }); leftOut.push({ path, why: `it could not be copied: ${e.message}` });
      }
    }
  }
  return { seen, walked, busy, folders, leftOut };
}

/** Leaves in `files` exactly the staged files and the source's folders, empty ones included. */
function tidy(files, staged, folders) {
  const wanted = new Set(folders);
  for (const path of staged.keys()) for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) wanted.add(dir);
  for (const folder of wanted) mkdirSync(join(files, folder), { recursive: true, mode: 0o700 });
  const now = listTree(files);
  for (const path of now.files) if (path !== DB && path !== CANVAS && !staged.has(path)) rmSync(join(files, path));
  for (const folder of now.folders.reverse()) if (!wanted.has(folder)) rmdirSync(join(files, folder));
  return [...wanted].sort();
}

/** Reads every file under `root` again and refuses anything that is not exactly what the manifest says. */
function verifyFiles(root, manifest, renamed = {}) {
  const found = listTree(root), files = new Map(Object.entries(manifest.files).map(([path, f]) => [renamed[path] ?? path, f]));
  const differs = (what, got, want) => {
    const has = new Set(got), wanted = new Set(want);
    const lost = want.filter((p) => !has.has(p)), extra = got.filter((p) => !wanted.has(p));
    if (lost.length) throw new BackupError(`the manifest does not match: ${what} missing: ${few(lost)}`);
    if (extra.length) throw new BackupError(`the manifest does not match: ${what} not listed: ${few(extra)}`);
  };
  differs("files", found.files, [...files.keys()]);
  differs("folders", found.folders, manifest.folders);
  for (const [path, want] of files) {
    const got = readThrough(join(root, path));
    if (got.bytes !== want.bytes || got.sha256 !== want.sha256) throw new BackupError(`the manifest does not match: ${path} has different bytes`);
  }
}

/**
 * Takes one backup into a new folder under `out` and returns its path and counts. Safe while the app writes.
 *
 * The databases are copied first and the files after them, because the app always finishes a file before it commits the
 * row that names it. A file that arrives later is not in the database copy, so an upload like that stays out and goes
 * into the next backup. A file that is deleted in between would leave a row without its file, so then the databases are
 * copied again, until every file they name is here.
 */
export async function takeFullBackup(input, deps = {}) {
  const at = deps.at ?? (() => {}), known = new Set(input.knownMissing ?? []);
  const db = sourcePath(input.db, "--db", "file"), canvas = sourcePath(input.canvas, "--canvas-db", "file"), store = sourcePath(input.store, "--store", "folder");
  const library = input.library === null ? null : sourcePath(input.library, "--library", "folder"), out = sourcePath(input.out, "--out", "folder");
  // The app looks for the journals beside the path it was given, also when that is a link to a file somewhere else.
  const givenDb = fullPath(input.db, "--db");
  if (basename(givenDb) !== DB) throw new BackupError(`--db must be a file called ${DB}: the agent run journals know their database by that name`);
  if (db === canvas) throw new BackupError("--db and --canvas-db are the same file");
  // The app does not open a library without this file. An unplugged disk can leave an empty folder in its place.
  if (library && !existsSync(join(library, "library.json"))) throw new BackupError(`--library: ${library} has no library.json, so it is not a library`);
  const trees = [{ name: STORE, root: store }, { name: JOURNALS, root: join(realpathSync.native(dirname(givenDb)), JOURNALS) }, ...(library ? [{ name: LIBRARY, root: library, skip: [".git"] }] : [])];
  if (trees.some(({ root }) => inside(out, root))) throw new BackupError("--out must not be inside a folder that is backed up");
  outsideLibrary(out, "--out");
  // A disk that is unplugged takes its files with it, and an empty folder may be left in its place.
  const identity = (root) => { const info = lstatSync(root, { throwIfNoEntry: false }); return info && `${info.dev} ${info.ino}`; };
  const sources = trees.filter((t) => t.name !== JOURNALS).map(({ name, root }) => ({ name, root, id: identity(root) }));
  const requireSources = () => { for (const { name, root, id } of sources) if (identity(root) !== id) throw new BackupError(`the ${name} folder ${root} went away during the copy`); };

  const folder = join(out, `stash-${new Date().toISOString().replace(/[-:]/g, "")}`), work = folder + UNFINISHED, files = join(work, FILES);
  if (existsSync(folder)) throw new BackupError(`${folder} exists already`);
  mkdirSync(work, { mode: 0o700 });
  try {
    mkdirSync(files, { mode: 0o700 });
    const staged = new Map();
    let takenAt, databases, copied, named, lastMissing = "", rounds = 0;
    for (;;) {
      rounds++;
      const before = trees.flatMap(({ name, root, skip }) => (existsSync(root) ? listTree(root, skip).files.map((f) => `${name}/${f}`) : []));
      await at("listed", rounds);
      takenAt = new Date().toISOString();
      databases = await copyDatabases(db, canvas, files, at);
      requireSameStore(join(files, DB), store);
      await at("databases", rounds);
      const copy = reader(join(files, DB)), canvasCopy = reader(join(files, CANVAS));
      let registered;
      try { registered = registeredUploads(copy); named = namedFiles(copy, canvasCopy); } finally { copy.close(); canvasCopy.close(); }
      copied = copyTrees(trees, files, staged, registered, known);
      requireSources();
      await at("files", rounds);

      const existed = new Set(before), out = new Set(copied.leftOut.map((f) => f.path));
      const noRow = (path) => IN_UPLOADS.test(path) && !registered.has(path);
      // Of a file that is gone now, only an upload may stay from an earlier round: the app never writes one twice. The
      // earlier copy of a journal or a page can be older than the database copy.
      for (const path of staged.keys()) if (noRow(path) || (!copied.seen.has(path) && !(IN_UPLOADS.test(path) && existed.has(path)))) staged.delete(path);
      // A file made after the list and gone again was in a folder that may have been half deleted when it was copied.
      const cameAndWent = (p) => !existed.has(p) && !IN_UPLOADS.test(p) && !existsSync(copied.walked.get(p));
      const gone = [...new Set([...before, ...copied.walked.keys()])].filter((p) => !out.has(p) && !TEMPORARY.test(p) && !noRow(p) && (!staged.has(p) || cameAndWent(p)));
      const holds = ({ path, or, bytes }) => [path, or].some((p) => p && staged.has(p) && (bytes === undefined || staged.get(p).bytes === bytes));
      const missing = named.needed.filter((f) => !holds(f)), refused = missing.filter((f) => !known.has(f.path));
      named.missing = missing;
      if (library && !staged.has(LIBRARY_INDEX)) throw new BackupError(`--library: ${library} lost library.json during the backup`);
      if (!gone.length && !refused.length) break;
      const now = JSON.stringify(refused.map((f) => f.path));
      if (!gone.length && now === lastMissing && !refused.some((f) => copied.busy.has(f.path))) throw new BackupError(`stash.db names ${refused.length} file(s) that are missing or cut short in the live folders, or have no row in uploads: ${few(refused.map((f) => f.path))}. ` +
        "Repair that, or accept each one with --known-missing <path>", { missing: refused.map(({ path, by }) => ({ path, by })) });
      if (rounds === ROUNDS) throw new BackupError(`files kept changing or disappearing during the copy (${few([...gone, ...refused.map((f) => f.path)])}); try again`);
      lastMissing = now;
      await pause(250);
    }

    const folders = tidy(files, staged, copied.folders), entry = ({ bytes, sha256, mtimeMs }) => ({ bytes, sha256, mtimeMs });
    if (!folders.includes(PERSONAL_DIR)) throw new BackupError("the backup is missing store/workspaces/personal");
    requireSameStore(join(files, DB), join(files, STORE));
    for (const name of Object.keys(databases)) staged.set(name, readThrough(join(files, name)));
    const manifest = {
      format: FORMAT, takenAt, rounds, library: library !== null, databases, folders,
      files: Object.fromEntries([...staged].sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, f]) => [path, entry(f)])),
      leftOut: copied.leftOut, knownMissing: named.missing.map(({ path, by }) => ({ path, by })),
      // Named only by a canvas, a chat, a receipt or an undo record, and already gone from the live store.
      goneBefore: named.mentioned.filter((f) => !staged.has(f.path)).map(({ path, by }) => ({ path, by })), unreadableCanvases: named.unreadable,
    };
    verifyFiles(files, manifest);
    for (const dir of [...folders].reverse()) sync(join(files, dir));
    sync(files);
    await at("verified", rounds);
    const text = JSON.stringify(manifest, null, 1) + "\n";
    for (const [name, body] of [[MANIFEST, text], [SEAL, `${sha256(text)}  ${MANIFEST}\n`]]) { writeFileSync(join(work, name), body, { flag: "wx", mode: 0o600 }); sync(join(work, name)); }
    sync(work);
    await at("sealed", rounds);
    renameSync(work, folder);
    sync(out);
    return {
      folder, ...summary(manifest), rounds, leftOut: manifest.leftOut, goneBefore: manifest.goneBefore.length, unreadableCanvases: manifest.unreadableCanvases.length,
      unfinished: readdirSync(out).filter((n) => n.startsWith("stash-") && n.endsWith(UNFINISHED)),
    };
  } catch (e) { rmSync(work, { recursive: true, force: true }); throw e; }
}

const summary = (m) => ({
  takenAt: m.takenAt, files: Object.keys(m.files).length, bytes: Object.values(m.files).reduce((n, f) => n + f.bytes, 0), library: m.library,
  rows: Object.values(m.databases).reduce((n, d) => n + Object.values(d.rows).reduce((k, r) => k + r.n, 0), 0), knownMissing: m.knownMissing,
});

/** The manifest of a finished backup whose every byte matches it. Anything else is refused. */
export function readFullBackup(folder) {
  if (folder.endsWith(UNFINISHED)) throw new BackupError(`${folder} is an unfinished backup`);
  let text, seal;
  try { text = readFileSync(join(folder, MANIFEST), "utf8"); seal = readFileSync(join(folder, SEAL), "utf8"); }
  catch { throw new BackupError(`${folder} is not a finished backup: it has no manifest`); }
  if (seal !== `${sha256(text)}  ${MANIFEST}\n`) throw new BackupError(`the manifest does not match ${SEAL}`);
  const manifest = JSON.parse(text);
  if (manifest.format !== FORMAT) throw new BackupError(`unknown backup format ${manifest.format}`);
  const extra = readdirSync(folder).filter((n) => ![FILES, MANIFEST, SEAL, ".DS_Store"].includes(n));
  if (extra.length) throw new BackupError(`the backup folder holds something else: ${few(extra)}`);
  verifyFiles(join(folder, FILES), manifest);
  if (manifest.library && !Object.hasOwn(manifest.files, LIBRARY_INDEX)) throw new BackupError("the backup marks library included, but library/library.json is missing");
  if (!manifest.folders.includes(PERSONAL_DIR)) throw new BackupError("the backup is missing store/workspaces/personal");
  return manifest;
}

/** Whether `to` is there already. Only an empty folder may be: not a file, a link or a folder that holds anything. */
function emptyFolderAt(to) {
  const info = lstatSync(to, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) throw new BackupError(`--to: ${to} is not a folder`);
  if (info && readdirSync(to).length) throw new BackupError(`--to: ${to} is not empty; a restore only goes into an empty folder`);
  return Boolean(info);
}

/**
 * Restores a backup into `to`, a folder that does not exist yet or is empty. Never overwrites or deletes: every file is
 * made new. stash.db gets its name last, after everything was read back and matched, and without it the app does not
 * start on the folder.
 */
export function restoreFullBackup(input, deps = {}) {
  const at = deps.at ?? (() => {}), from = sourcePath(input.from, "--from", "folder"), to = fullPath(input.to, "--to");
  const parent = sourcePath(dirname(to), "the folder around --to", "folder"), real = emptyFolderAt(to) ? realpathSync.native(to) : join(parent, basename(to));
  if (inside(real, from) || inside(from, real)) throw new BackupError("--to and --from must not contain each other");
  outsideLibrary(real, "--to");
  const manifest = readFullBackup(from);
  at("verified");
  if (emptyFolderAt(to)) chmodSync(to, 0o700); else mkdirSync(to, { mode: 0o700 }); // looked at again: reading the backup can take minutes
  try { fillFolder(from, to, manifest, at); }
  catch (e) { throw new BackupError(`the restore stopped and ${to} is not usable; restore again into another folder (${e.message})`); }
  return {
    folder: to, ...summary(manifest),
    env: { STASH_DB: join(to, DB), STASH_CANVAS_DB: join(to, CANVAS), STASH_STORE_MEDIA: join(to, STORE), ...(manifest.library ? { STASH_DATA_HOME: join(to, LIBRARY) } : {}) },
  };
}

function fillFolder(from, to, manifest, at) {
  const waiting = `${DB}.restoring`, media = manifest.folders.filter((f) => f === STORE || f.startsWith(`${STORE}/`));
  // The media store first: with it and without stash.db the app refuses the folder. An empty one it would start to use.
  for (const folder of new Set([...media, ...manifest.folders])) { mkdirSync(join(to, folder), { mode: 0o700 }); at("folder", folder); }
  for (const [path, file] of Object.entries(manifest.files)) readThrough(join(from, FILES, path), join(to, path === DB ? waiting : path), "wx", file.mtimeMs);
  at("copied");
  verifyFiles(to, manifest, { [DB]: waiting });
  verifyBackup(join(to, waiting), manifest.databases[DB]);
  verifyBackup(join(to, CANVAS), manifest.databases[CANVAS]);
  requireSameStore(join(to, waiting), join(to, STORE));
  if (manifest.library && !existsSync(join(to, LIBRARY_INDEX))) throw new BackupError("restored library is missing library.json");
  for (const folder of [...manifest.folders].reverse()) sync(join(to, folder));
  at("matched");
  closeSync(openSync(join(to, DB), "wx", 0o600)); // fails when something else made a stash.db; a rename alone would replace it
  renameSync(join(to, waiting), join(to, DB));
  sync(to);
}
