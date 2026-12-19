/**
 * Where a site make keeps its files (Maker-D). Everything lives under makePath(makeId, ...):
 *   site/r<rev>/        pages and styles.css of one rev (never changed after it is written)
 *   site/media/         media and font files shared by every rev (named by content key)
 *   site/stage-<uuid>/  a rev being written; renamed to r<rev> only when the database commit is about to happen
 *   site/last-export.json, export/site-r<rev>/  the newest self-contained export
 *   site/plan.json      the site plan (sections, references, palette, fonts, mode) the panel edits
 *   site/plan-roles.json  the scroll act of each plan section, by key (kept out of plan.json; review 2z)
 *   site/r<rev>/runtime/  a scroll-mode rev's pinned scroll runtime (written by the builder, checked on export)
 *   site/scrub-cache/   scrub-ready encodes of a scroll site's videos and their frame-0 posters (by source bytes)
 */
import { join } from "node:path";
import { makePath, repoRoot } from "@stash/data";

export const siteRoot = (makeId: string) => makePath(makeId, "site").abs;
export const siteMediaDir = (makeId: string) => makePath(makeId, "site/media").abs;
export const siteRevDir = (makeId: string, rev: number) => makePath(makeId, `site/r${rev}`).abs;
export const siteStageDir = (makeId: string) => makePath(makeId, `site/stage-${crypto.randomUUID()}`).abs;
export const siteExportDir = (makeId: string, rev: number) => makePath(makeId, `export/site-r${rev}`).abs;
export const lastExportFile = (makeId: string) => makePath(makeId, "site/last-export.json").abs;
/** The sections list, references, palette and fonts the user set up in the panel (SitePlanSchema). */
export const siteScrubCacheDir = (makeId: string) => makePath(makeId, "site/scrub-cache").abs;
export const sitePlanFile = (makeId: string) => makePath(makeId, "site/plan.json").abs;
/** Scroll acts of the plan's sections ({key: role}), kept beside plan.json so plan.json keeps the shape an older build parses. */
export const sitePlanRolesFile = (makeId: string) => makePath(makeId, "site/plan-roles.json").abs;

/** tailwindcss's own CSS files (read at build time; the package is a dependency of @stash/maker). */
export function siteTailwindDir(): string {
  return join(/*turbopackIgnore: true*/ repoRoot(), "packages", "maker", "node_modules", "tailwindcss");
}

/** Inter Variable (OFL), the default text font of every site. */
export function defaultSiteFontFile(): string {
  return join(/*turbopackIgnore: true*/ repoRoot(), "apps", "web", "node_modules", "@fontsource-variable", "inter", "files", "inter-latin-wght-normal.woff2");
}

const KEY = Symbol.for("stash.site-locks");
type G = typeof globalThis & { [KEY]?: Map<string, Promise<unknown>> };

/**
 * One writer per make in this process (the rev check in the database refuses writers from elsewhere). Next may load
 * the route module more than once, so the queue lives on globalThis.
 */
export async function withMakeLock<T>(makeId: string, fn: () => Promise<T>): Promise<T> {
  const locks = ((globalThis as G)[KEY] ??= new Map());
  const before = locks.get(makeId) ?? Promise.resolve();
  const run = before.then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(makeId, tail);
  try {
    return await run;
  } finally {
    if (locks.get(makeId) === tail) locks.delete(makeId);
  }
}
