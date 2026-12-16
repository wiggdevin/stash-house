import { chromium } from "playwright-core";
import { chromiumEnv, resolveChromium } from "../src/export";

export function launchSiteBrowser() {
  const executablePath = resolveChromium();
  if (!executablePath) throw new Error("Chromium required for scroll measurements");
  return chromium.launch({ executablePath, headless: true, chromiumSandbox: true, env: chromiumEnv() });
}
