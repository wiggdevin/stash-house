import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const INTER_FILES: Record<string, string> = { "inter-latin.woff2": "inter-latin-wght-normal.woff2", "inter-latin-ext.woff2": "inter-latin-ext-wght-normal.woff2" };
const cache = new Map<string, Buffer>();

export function interFont(name: string): Buffer | null {
  const file = INTER_FILES[name];
  if (!file) return null;
  if (cache.has(name)) return cache.get(name)!;
  const cwd = process.cwd();
  const path = [join(cwd, "node_modules"), join(cwd, "apps", "web", "node_modules")].map((d) => join(d, "@fontsource-variable", "inter", "files", file)).find(existsSync);
  if (!path) return null;
  const bytes = readFileSync(path);
  cache.set(name, bytes);
  return bytes;
}
