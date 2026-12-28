import { expect, it } from "vitest";
import { resolveFfmpeg } from "@stash/maker/clip";
import { resolveChromium } from "@stash/maker/export";

// The render tests of this app are skipped where ffmpeg or headless Chromium is not found. In CI a skip would hide that
// nothing was rendered, so there a missing tool fails here. One that is found but cannot start fails the tests that use it.
it("finds ffmpeg and headless Chromium in CI, so that no render test is skipped there", (ctx) => {
  const missing = [...(resolveFfmpeg() ? [] : ["ffmpeg"]), ...(resolveChromium() ? [] : ["headless Chromium"])];
  if (missing.length && !process.env.CI) return ctx.skip(`${missing.join(" and ")} not found: the tests that need it are skipped`);
  expect(missing).toEqual([]);
});
