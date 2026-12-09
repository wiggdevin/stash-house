/**
 * Inter Variable (the app's own UI face, @fontsource-variable/inter, OFL-1.1) for the export page, which loads no
 * Next bundles. Two subsets: latin and latin-ext. Files are read from the installed package, never copied into git.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const INTER_FILES: Record<string, string> = {
  "inter-latin.woff2": "inter-latin-wght-normal.woff2",
  "inter-latin-ext.woff2": "inter-latin-ext-wght-normal.woff2",
};

function packageDirs(cwd = process.cwd()): string[] {
  return [join(cwd, "node_modules"), join(cwd, "apps", "web", "node_modules")].map((d) => join(d, "@fontsource-variable", "inter", "files"));
}

const cache = new Map<string, Buffer>();

/** The woff2 bytes for one published name, or null for an unknown name or a missing package. */
export function interFont(name: string): Buffer | null {
  const file = INTER_FILES[name];
  if (!file) return null;
  const hit = cache.get(name);
  if (hit) return hit;
  const path = packageDirs()
    .map((d) => join(d, file))
    .find((p) => existsSync(p));
  if (!path) return null;
  const bytes = readFileSync(path);
  cache.set(name, bytes);
  return bytes;
}
