import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CHROMIUM_REVISION = "1255";
const CHROMIUM_ARGS = ["--disable-gpu", "--disable-extensions", "--no-first-run", "--disable-background-networking", "--disable-sync"];
type Vars = Partial<Record<"STASH_CHROMIUM_PATH" | "PLAYWRIGHT_BROWSERS_PATH", string>>;
const fromProcess = (): Vars => ({ STASH_CHROMIUM_PATH: process.env.STASH_CHROMIUM_PATH, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH });

export function chromiumCandidates(vars: Vars = fromProcess(), home = homedir()): string[] {
  const shell = join(vars.PLAYWRIGHT_BROWSERS_PATH ?? join(home, "Library", "Caches", "ms-playwright"), `chromium_headless_shell-${CHROMIUM_REVISION}`);
  return [
    ...(vars.STASH_CHROMIUM_PATH ? [vars.STASH_CHROMIUM_PATH] : []),
    join(shell, "chrome-headless-shell-mac-arm64", "chrome-headless-shell"),
    join(shell, "chrome-headless-shell-mac-x64", "chrome-headless-shell"),
    join(shell, "chrome-headless-shell-linux64", "chrome-headless-shell"),
  ];
}

export const resolveChromium = (vars: Vars = fromProcess(), exists: (p: string) => boolean = existsSync): string | null =>
  chromiumCandidates(vars).find((p) => exists(p)) ?? null;

export function chromiumEnv(vars: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "USER", "LOGNAME", "DISPLAY", "XDG_RUNTIME_DIR"]) {
    const v = vars[k];
    if (typeof v === "string" && v) out[k] = v;
  }
  return out;
}

export async function launchChromium<T>(opts: { executablePath: string; timeout: number }): Promise<T> {
  const { chromium } = await import("playwright-core");
  return (await chromium.launch({ executablePath: opts.executablePath, timeout: opts.timeout, headless: true, chromiumSandbox: true, env: chromiumEnv(), args: CHROMIUM_ARGS })) as unknown as T;
}
