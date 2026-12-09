// @vitest-environment node
/**
 * S3a-1 decision 7: a canvas (source) build is unchanged. Canvas frames -> siteSpecFromFrames -> buildSite gives the
 * bytes saved at the branch point (e2da4eb). `GOLDEN_WRITE=1` rewrites them; only at a branch point.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildSite } from "@stash/maker/site";
import { siteSpecFromFrames } from "@/maker/site/from-canvas";
import { anchorFrames, frame, text } from "./canvas-golden-frames";

const FIXTURES = join(import.meta.dirname, "fixtures", "canvas-legacy");
describe("canvas builds are unchanged (S3a-1 decision 7)", () => {
  it("builds the same bytes as at the branch point", async () => {
    const frames = [
      { frame: frame("hero", 0, 450, { name: "Hero" }), children: [text("t1", "hero", 360, 90, 72, "Big title"), text("t2", "hero", 720, 600, 18, "Body copy")] },
      { frame: frame("story", 0, 1500, { name: "Story" }), children: [text("t3", "story", 720, 1500, 32, "Our story")] },
      { frame: frame("about", 1, 450, { name: "About us" }), children: [text("t4", "about", 720, 450, 48, "About")] },
    ];
    const spec = siteSpecFromFrames({ title: "Studio", frames });
    const out = mkdtempSync(join(tmpdir(), "site-canvas-golden-"));
    await buildSite({ spec, outDir: join(out, "r1"), mediaDir: join(out, "media"), resolveMedia: () => null, fonts: [], defaultFont: null });
    const files = Object.fromEntries(readdirSync(join(out, "r1")).sort().map((f) => [f, readFileSync(join(out, "r1", f), "utf8")]));
    if (process.env.GOLDEN_WRITE === "1") {
      mkdirSync(FIXTURES, { recursive: true });
      for (const [f, t] of Object.entries(files)) writeFileSync(join(FIXTURES, f), t);
    }
    const saved = Object.fromEntries(readdirSync(FIXTURES).sort().map((f) => [f, readFileSync(join(FIXTURES, f), "utf8")]));
    expect(Object.keys(files)).toEqual(Object.keys(saved));
    for (const f of Object.keys(saved)) expect(files[f], f).toBe(saved[f]);
  });

  it("keeps the branch-point wrapper ids for frames named \"Anchor pricing\" and \"anchor-faq\" (fix batch, BLOCK 5)", async () => {
    // Saved from e2da4eb's maker code by apps/web/.tmp/golden-gen.ts (never from the new code).
    const dir = join(import.meta.dirname, "fixtures", "canvas-legacy-anchor");
    const spec = siteSpecFromFrames({ title: "Studio", frames: anchorFrames() });
    const out = mkdtempSync(join(tmpdir(), "site-canvas-golden-"));
    await buildSite({ spec, outDir: join(out, "r1"), mediaDir: join(out, "media"), resolveMedia: () => null, fonts: [], defaultFont: null, source: "canvas" });
    const saved = readdirSync(dir).sort();
    expect(readdirSync(join(out, "r1")).sort()).toEqual(saved);
    for (const f of saved) expect(readFileSync(join(out, "r1", f), "utf8"), f).toBe(readFileSync(join(dir, f), "utf8"));
  });
});
