import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import type { SiteSpec } from "@stash/schema";
import { chromiumEnv, resolveChromium } from "../src/export";
import { buildSite, type SiteBuildInput } from "../src/site";

export function launchSiteBrowser() {
  const executablePath = resolveChromium();
  if (!executablePath) throw new Error("Chromium required for scroll measurements");
  return chromium.launch({ executablePath, headless: true, chromiumSandbox: true, env: chromiumEnv() });
}

export const tmpDir = (prefix = "stash-site-") => mkdtempSync(join(tmpdir(), prefix));

export async function buildRev(spec: SiteSpec, opts: Partial<SiteBuildInput> & { root?: string; dir?: string } = {}) {
  const root = opts.root ?? tmpDir(), dir = opts.dir ?? "r1", outDir = opts.outDir ?? join(root, dir), mediaDir = opts.mediaDir ?? join(root, "media");
  const out = await buildSite({ resolveMedia: () => null, fonts: [], defaultFont: null, ...opts, spec, outDir, mediaDir });
  const page = (p = "index") => readFileSync(join(outDir, `${p}.html`), "utf8");
  const css = () => readFileSync(join(outDir, "styles.css"), "utf8");
  const current = out.pages.map((p) => ({ ...p, html: readFileSync(join(outDir, p.file), "utf8") }));
  return { root, outDir, mediaDir, out, page, css, current };
}
