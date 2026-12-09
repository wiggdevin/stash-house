import { existsSync, realpathSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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

/** Workspace path resolver. Reject links outright, including dangling links and links in a new leaf's parents. */
export function workspaceMediaPath(scope: { workspaceId: string }, name = ""): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(scope.workspaceId)) throw new WritePathError("invalid workspace");
  if (name && name.split("/").some(part => !part || part === "." || part === ".." || /[\\%\x00-\x1f]/.test(part))) {
    throw new WritePathError("invalid media path");
  }
  const root = storeMediaHome();
  let path = root;
  for (const part of ["workspaces", scope.workspaceId, ...(name ? name.split("/") : [])]) {
    path = join(/*turbopackIgnore: true*/ path, part);
    try {
      if (lstatSync(path).isSymbolicLink()) throw new WritePathError("media symlink refused");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (!insideReal(root,path)) throw new WritePathError("media outside store");
  return assertOutsideDataHome(path,"workspace media");
}

/** Deferred maker/agent producers are reachable only in open mode. Never select personal in Google mode. */
export function openMediaScope(): { workspaceId: string } {
  if (process.env.STASH_AUTH_MODE === "google") throw new WritePathError("workspace media scope required");
  return { workspaceId: "personal" };
}

export function uploadsHome(scope = openMediaScope()): string {
  return workspaceMediaPath(scope,"uploads");
}
export function makesHome(scope = openMediaScope()): string {
  return workspaceMediaPath(scope,"makes");
}

const MAKE_ID_RE = /^m_[0-9a-f]{32}$/;
const MAKE_REL_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

export function makePath(makeId: string, rel = "", scope = openMediaScope()): { abs: string; mediaPath: string } {
  if (!MAKE_ID_RE.test(makeId)) throw new WritePathError("bad make id");
  if (rel !== "" && (!MAKE_REL_RE.test(rel) || rel.split("/").some(p => p === "." || p === ".."))) throw new WritePathError("bad make path");
  const mediaPath = rel ? `makes/${makeId}/${rel}` : `makes/${makeId}`;
  return {abs:workspaceMediaPath(scope,mediaPath),mediaPath};
}

export function requireMediaLayout(fresh: boolean, digest:string): void {
  const root = storeMediaHome();
  const personal = workspaceMediaPath({workspaceId:"personal"});
  const marker=join(dirname(personal),".stash-store-layout");
  if (fresh) {
    if (existsSync(root) && readdirSync(root).length) throw new WritePathError("nonempty store requires migration");
    mkdirSync(personal,{recursive:true,mode:0o700});
    writeFileSync(marker,digest,{flag:"wx",mode:0o600});
  } else if (!existsSync(personal) || !lstatSync(personal).isDirectory() || !existsSync(marker) ||
      !lstatSync(marker).isFile() || lstatSync(marker).isSymbolicLink() || readFileSync(marker,"utf8")!==digest) {
    throw new WritePathError("store marker without workspace media layout");
  }
}
