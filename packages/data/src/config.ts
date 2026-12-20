import { existsSync, realpathSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { homedir } from "node:os";

const DEFAULT_DATA_HOME = join(homedir(), "projects", "clones", "stash-library-data");
export const dataHome = (): string => resolve(/*turbopackIgnore: true*/ process.env.STASH_DATA_HOME ?? DEFAULT_DATA_HOME);
export function repoRoot(start: string = process.cwd()): string {
  for (let dir = start; ;) {
    if (existsSync(join(/*turbopackIgnore: true*/ dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`stash-studio repo root not found above ${start}`);
    dir = parent;
  }
}
function realish(p: string): string {
  const abs = resolve(/*turbopackIgnore: true*/ p);
  let dir = abs;
  while (!existsSync(/*turbopackIgnore: true*/ dir)) { const parent = dirname(dir); if (parent === dir) return abs; dir = parent; }
  return join(/*turbopackIgnore: true*/ realpathSync(/*turbopackIgnore: true*/ dir), relative(dir, abs));
}
export class WritePathError extends Error {}
export const insideReal = (root: string, p: string): boolean => { const b = relative(realish(root), realish(p)); return b === "" || !(b.startsWith("..") || isAbsolute(b)); };
export function assertOutsideDataHome(path: string, label: string): string {
  if (insideReal(dataHome(), path)) throw new WritePathError(`${label} (${path}) is inside the read-only data home ${dataHome()}; point it elsewhere`);
  return path;
}
export const defaultStorePath = (): string => assertOutsideDataHome(process.env.STASH_DB ?? join(/*turbopackIgnore: true*/ repoRoot(), "data", "stash.db"), "STASH_DB");
/** The sync server's canvas database, resolved as apps/sync/src/config.ts does. */
export const canvasDbPath = (): string => assertOutsideDataHome(process.env.STASH_CANVAS_DB ?? join(/*turbopackIgnore: true*/ repoRoot(), "data", "canvas.db"), "STASH_CANVAS_DB");
export const storeMediaHome = (): string => assertOutsideDataHome(process.env.STASH_STORE_MEDIA ?? join(/*turbopackIgnore: true*/ repoRoot(), "data", "store"), "STASH_STORE_MEDIA");

export function workspaceMediaPath(scope: { workspaceId: string }, name = ""): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(scope.workspaceId)) throw new WritePathError("invalid workspace");
  if (name && name.split("/").some((p) => !p || p === "." || p === ".." || /[\\%\x00-\x1f]/.test(p))) throw new WritePathError("invalid media path");
  const root = storeMediaHome();
  let path = root;
  for (const part of ["workspaces", scope.workspaceId, ...(name ? name.split("/") : [])]) {
    path = join(/*turbopackIgnore: true*/ path, part);
    try { if (lstatSync(path).isSymbolicLink()) throw new WritePathError("media symlink refused"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  if (!insideReal(root, path)) throw new WritePathError("media outside store");
  return assertOutsideDataHome(path, "workspace media");
}
export function openMediaScope(): { workspaceId: string } {
  if (process.env.STASH_AUTH_MODE === "google") throw new WritePathError("workspace media scope required");
  return { workspaceId: "personal" };
}
export const uploadsHome = (scope = openMediaScope()): string => workspaceMediaPath(scope, "uploads");
export const makesHome = (scope = openMediaScope()): string => workspaceMediaPath(scope, "makes");
const MAKE_ID_RE = /^m_[0-9a-f]{32}$/, MAKE_REL_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
export function makePath(makeId: string, rel = "", scope = openMediaScope()): { abs: string; mediaPath: string } {
  if (!MAKE_ID_RE.test(makeId)) throw new WritePathError("bad make id");
  if (rel !== "" && (!MAKE_REL_RE.test(rel) || rel.split("/").some((p) => p === "." || p === ".."))) throw new WritePathError("bad make path");
  const mediaPath = rel ? `makes/${makeId}/${rel}` : `makes/${makeId}`;
  return { abs: workspaceMediaPath(scope, mediaPath), mediaPath };
}
export function requireMediaLayout(fresh: boolean, digest: string): void {
  const root = storeMediaHome(), personal = workspaceMediaPath({ workspaceId: "personal" }), marker = join(dirname(personal), ".stash-store-layout");
  if (fresh) {
    if (existsSync(root) && readdirSync(root).length) throw new WritePathError("nonempty store requires migration");
    mkdirSync(personal, { recursive: true, mode: 0o700 }); writeFileSync(marker, digest, { flag: "wx", mode: 0o600 });
  } else if (!existsSync(personal) || !lstatSync(personal).isDirectory() || !existsSync(marker) || !lstatSync(marker).isFile() || lstatSync(marker).isSymbolicLink() || readFileSync(marker, "utf8") !== digest) {
    throw new WritePathError("store marker without workspace media layout");
  }
}
