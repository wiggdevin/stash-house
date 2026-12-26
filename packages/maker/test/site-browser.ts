import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { afterAll } from "vitest";
import type { SiteSpec } from "@stash/schema";
import { chromiumEnv, resolveChromium } from "../src/export";
import { buildSite, type SiteBuildInput } from "../src/site";

export function launchSiteBrowser() {
  const executablePath = resolveChromium();
  if (!executablePath) throw new Error("Chromium required for scroll measurements");
  // On Linux headless Chromium moves letters to whole pixels, which makes a line a few pixels wider. A Mac does not, and
  // neither does the renderer of the MP4s (motion-studio/frames/page.ts).
  return chromium.launch({ executablePath, headless: true, chromiumSandbox: true, env: chromiumEnv(), args: ["--font-render-hinting=none"] });
}

const made: string[] = [];
afterAll(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
/** A folder that is gone when the test file that asked for it has ended. */
export const tmpDir = (prefix = "stash-site-") => { const dir = mkdtempSync(join(tmpdir(), prefix)); made.push(dir); return dir; };

export async function buildRev(spec: SiteSpec, opts: Partial<SiteBuildInput> & { root?: string; dir?: string } = {}) {
  const root = opts.root ?? tmpDir(), dir = opts.dir ?? "r1", outDir = opts.outDir ?? join(root, dir), mediaDir = opts.mediaDir ?? join(root, "media");
  const out = await buildSite({ resolveMedia: () => null, fonts: [], defaultFont: null, ...opts, spec, outDir, mediaDir });
  const page = (p = "index") => readFileSync(join(outDir, `${p}.html`), "utf8");
  const css = () => readFileSync(join(outDir, "styles.css"), "utf8");
  const current = out.pages.map((p) => ({ ...p, html: readFileSync(join(outDir, p.file), "utf8") }));
  return { root, outDir, mediaDir, out, page, css, current };
}
