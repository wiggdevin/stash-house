import { join } from "node:path";
import { makePath, repoRoot } from "@stash/data";

export const siteMediaDir = (makeId: string) => makePath(makeId, "site/media").abs;
export const siteRevDir = (makeId: string, rev: number) => makePath(makeId, `site/r${rev}`).abs;
export const siteStageDir = (makeId: string) => makePath(makeId, `site/stage-${crypto.randomUUID()}`).abs;
export const siteExportDir = (makeId: string, rev: number) => makePath(makeId, `export/site-r${rev}`).abs;
export const lastExportFile = (makeId: string) => makePath(makeId, "site/last-export.json").abs;
export const siteScrubCacheDir = (makeId: string) => makePath(makeId, "site/scrub-cache").abs;
export const sitePlanFile = (makeId: string) => makePath(makeId, "site/plan.json").abs;
export const sitePlanRolesFile = (makeId: string) => makePath(makeId, "site/plan-roles.json").abs;

export const siteTailwindDir = (): string => join(/*turbopackIgnore: true*/ repoRoot(), "packages", "maker", "node_modules", "tailwindcss");
export const defaultSiteFontFile = (): string => join(/*turbopackIgnore: true*/ repoRoot(), "apps", "web", "node_modules", "@fontsource-variable", "inter", "files", "inter-latin-wght-normal.woff2");

const KEY = Symbol.for("stash.site-locks");
type G = typeof globalThis & { [KEY]?: Map<string, Promise<unknown>> };

export async function withMakeLock<T>(makeId: string, fn: () => Promise<T>): Promise<T> {
  const locks = ((globalThis as G)[KEY] ??= new Map());
  const run = (locks.get(makeId) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(makeId, tail);
  try { return await run; } finally { if (locks.get(makeId) === tail) locks.delete(makeId); }
}
