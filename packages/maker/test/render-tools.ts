import { resolveFfmpeg } from "../src/clip/run";
import { resolveChromium } from "../src/export/chromium";

/**
 * The programs a render test needs. On a workstation without one, the tests that need it are skipped and the run says
 * so. In CI a skip would hide that nothing was rendered, so there the test file fails instead.
 */
export function orSkip<T>(name: string, setting: string, found: T | null, ci = Boolean(process.env.CI), say: (line: string) => void = console.warn): T | null {
  if (found !== null) return found;
  if (ci) throw new Error(`${name} was not found, and in CI a render test may not be skipped. .github/workflows/check.yml installs it.`);
  say(`${name} was not found, so the tests that need it are skipped. Install it or set ${setting}.`);
  return null;
}
export const testFfmpeg = () => orSkip("ffmpeg", "STASH_FFMPEG_PATH and STASH_FFPROBE_PATH", resolveFfmpeg());
export const testChromium = () => orSkip("headless Chromium", "STASH_CHROMIUM_PATH", resolveChromium());
