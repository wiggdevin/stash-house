/**
 * Headless Chromium for frame and site export (owner: integrator core; Maker-B uses it for PNG/JPG/PDF).
 * Never downloads a browser: it uses STASH_CHROMIUM_PATH or the Playwright cache revision that matches
 * playwright-core 1.65.1, and reports `null` when neither exists (routes answer 503).
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** chromium-headless-shell revision bundled with playwright-core 1.65.1. */
export const CHROMIUM_REVISION = "1255";

type Vars = Partial<Record<"STASH_CHROMIUM_PATH" | "PLAYWRIGHT_BROWSERS_PATH", string>>;

const fromProcess = (): Vars => ({
  STASH_CHROMIUM_PATH: process.env.STASH_CHROMIUM_PATH,
  PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
});

export function chromiumCandidates(vars: Vars = fromProcess(), home = homedir()): string[] {
  const cache = vars.PLAYWRIGHT_BROWSERS_PATH ?? join(home, "Library", "Caches", "ms-playwright");
  const shell = join(cache, `chromium_headless_shell-${CHROMIUM_REVISION}`);
  return [
    ...(vars.STASH_CHROMIUM_PATH ? [vars.STASH_CHROMIUM_PATH] : []),
    join(shell, "chrome-headless-shell-mac-arm64", "chrome-headless-shell"),
    join(shell, "chrome-headless-shell-mac-x64", "chrome-headless-shell"),
    join(shell, "chrome-headless-shell-linux64", "chrome-headless-shell"),
  ];
}

/** The first candidate that exists, or null. STASH_CHROMIUM_PATH wins only when it exists too. */
export function resolveChromium(vars: Vars = fromProcess(), exists: (p: string) => boolean = existsSync): string | null {
  return chromiumCandidates(vars).find((p) => exists(p)) ?? null;
}

/**
 * What Chromium gets to see of this process's environment: no API keys or tokens, only what it needs to start (audit
 * 2026-12-09 #24). Launches also set `chromiumSandbox: true`, because Playwright's default turns the sandbox off.
 */
export function chromiumEnv(vars: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "USER", "LOGNAME", "DISPLAY", "XDG_RUNTIME_DIR"]) {
    const v = vars[k];
    if (typeof v === "string" && v) out[k] = v;
  }
  return out;
}
