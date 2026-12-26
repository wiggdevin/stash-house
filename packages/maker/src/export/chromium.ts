import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CHROMIUM_REVISION = "1255", CHROMIUM_ARGS = ["--disable-gpu", "--disable-extensions", "--no-first-run", "--disable-background-networking", "--disable-sync"];
type Vars = Partial<Record<"STASH_CHROMIUM_PATH" | "PLAYWRIGHT_BROWSERS_PATH" | "XDG_CACHE_HOME", string>>;
const fromProcess = (): Vars => ({ STASH_CHROMIUM_PATH: process.env.STASH_CHROMIUM_PATH, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME });
export function chromiumCandidates(vars: Vars = fromProcess(), home = homedir()): string[] {
  // Where Playwright puts its browsers: the folder someone set, or else the cache folder of macOS and that of Linux.
  const caches = vars.PLAYWRIGHT_BROWSERS_PATH ? [vars.PLAYWRIGHT_BROWSERS_PATH] : [join(home, "Library", "Caches"), vars.XDG_CACHE_HOME || join(home, ".cache")].map((c) => join(c, "ms-playwright"));
  const shells = caches.flatMap((c) => ["mac-arm64", "mac-x64", "linux64", "linux-arm64"].map((a) => join(c, `chromium_headless_shell-${CHROMIUM_REVISION}`, `chrome-headless-shell-${a}`, "chrome-headless-shell")));
  return [...(vars.STASH_CHROMIUM_PATH ? [vars.STASH_CHROMIUM_PATH] : []), ...shells];
}
export const resolveChromium = (vars: Vars = fromProcess(), exists: (p: string) => boolean = existsSync): string | null => chromiumCandidates(vars).find(exists) ?? null;
export const chromiumEnv = (vars: Record<string, string | undefined> = process.env): Record<string, string> =>
  Object.fromEntries(["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "USER", "LOGNAME", "DISPLAY", "XDG_RUNTIME_DIR"].flatMap((k) => (typeof vars[k] === "string" && vars[k] ? [[k, vars[k]]] : [])));
export async function launchChromium<T>(opts: { executablePath: string; timeout: number }): Promise<T> {
  const { chromium } = await import("playwright-core");
  return (await chromium.launch({ executablePath: opts.executablePath, timeout: opts.timeout, headless: true, chromiumSandbox: true, env: chromiumEnv(), args: CHROMIUM_ARGS })) as unknown as T;
}
