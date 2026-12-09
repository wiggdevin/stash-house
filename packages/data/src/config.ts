import { existsSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { homedir } from "node:os";

/** Default data home on this machine. stash-library-data is READ-ONLY: nothing here ever writes to it. */
export const DEFAULT_DATA_HOME = join(homedir(), "projects", "clones", "stash-library-data");

export function dataHome(): string {
  return resolve(/*turbopackIgnore: true*/ process.env.STASH_DATA_HOME ?? DEFAULT_DATA_HOME);
}

/**
 * Repo root = nearest folder above cwd holding pnpm-workspace.yaml. Uses cwd (not import.meta), because
 * Next bundles this module into .next/ and import.meta paths point there.
 */
export function repoRoot(start: string = process.cwd()): string {
  let dir = start;
  for (;;) {
    if (existsSync(join(/*turbopackIgnore: true*/ dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`stash-studio repo root not found above ${start}`);
    dir = parent;
  }
}

/** Real path of `p`, or of its nearest existing ancestor plus the rest (the target may not exist yet). */
function realish(p: string): string {
  const abs = resolve(/*turbopackIgnore: true*/ p);
  let dir = abs;
  while (!existsSync(/*turbopackIgnore: true*/ dir)) {
    const parent = dirname(dir);
    if (parent === dir) return abs;
    dir = parent;
  }
  return join(/*turbopackIgnore: true*/ realpathSync(/*turbopackIgnore: true*/ dir), relative(dir, abs));
}

export class WritePathError extends Error {}

/** True when `p`'s real path (or its nearest existing ancestor's) stays inside `root`'s real path. */
export function insideReal(root: string, p: string): boolean {
  const back = relative(realish(root), realish(p));
  return back === "" || !(back.startsWith("..") || isAbsolute(back));
}

/**
 * Every write target (user store, store media, canvas db) must sit outside the read-only data home. Throws a
 * WritePathError when `path` resolves (symlinks included) into it. Returns `path` unchanged.
 */
export function assertOutsideDataHome(path: string, label: string): string {
  const home = realish(dataHome());
  const target = realish(path);
  const rel = relative(home, target);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    throw new WritePathError(`${label} (${path}) is inside the read-only data home ${dataHome()}; point it elsewhere`);
  }
  return path;
}

/** User store (boards, saves, user items). Lives in this repo under data/ (gitignored). */
export function defaultStorePath(): string {
  return assertOutsideDataHome(process.env.STASH_DB ?? join(/*turbopackIgnore: true*/ repoRoot(), "data", "stash.db"), "STASH_DB");
}

/** Folder for files users add (served under /media/store). */
export function storeMediaHome(): string {
  return assertOutsideDataHome(
    process.env.STASH_STORE_MEDIA ?? join(/*turbopackIgnore: true*/ repoRoot(), "data", "store"),
    "STASH_STORE_MEDIA",
  );
}

/** User uploads (POST /api/uploads): `<store media>/uploads/`, served as /media/store/uploads/... (gitignored). */
export function uploadsHome(): string {
  return join(/*turbopackIgnore: true*/ storeMediaHome(), "uploads");
}

/**
 * Maker layer files: `<store media>/makes/<makeId>/...`, served as /media/store/makes/... (never as HTML: sites are
 * served by their own CSP route). Gitignored with the rest of data/store.
 */
export function makesHome(): string {
  return join(/*turbopackIgnore: true*/ storeMediaHome(), "makes");
}

const MAKE_ID_RE = /^m_[0-9a-f]{32}$/;
const MAKE_REL_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

/**
 * Absolute path of `rel` inside one make's folder. Refuses a bad make id, absolute paths, `..`, and anything that
 * would land outside `<makesHome>/<makeId>/`. Returns the path and its store-relative media path.
 */
export function makePath(makeId: string, rel = ""): { abs: string; mediaPath: string } {
  if (!MAKE_ID_RE.test(makeId)) throw new WritePathError(`bad make id ${JSON.stringify(makeId)}`);
  if (rel !== "" && (!MAKE_REL_RE.test(rel) || rel.split("/").some((p) => p === "." || p === ".."))) {
    throw new WritePathError(`bad path inside make ${makeId}: ${JSON.stringify(rel)}`);
  }
  const base = join(/*turbopackIgnore: true*/ makesHome(), makeId);
  const abs = rel ? join(/*turbopackIgnore: true*/ base, rel) : base;
  const back = relative(base, abs);
  if (back.startsWith("..") || isAbsolute(back)) throw new WritePathError(`path escapes make ${makeId}`);
  // A symlink anywhere on the way (make folder, rev or media dir) must not lead out of the makes home (audit 2026-12-09).
  if (!insideReal(makesHome(), abs)) throw new WritePathError(`path escapes make ${makeId} through a link`);
  return { abs, mediaPath: rel ? `makes/${makeId}/${rel}` : `makes/${makeId}` };
}
