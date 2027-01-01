import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClipTimelineSchema, SiteSpecSchema } from "@stash/schema";
import { buildClipArgs, checkOutput, runTool } from "../src/clip";
import { exportSite, maxStashCounter } from "../src/site";
import { renderSitePages } from "../src/site/build";
import { verifySiteBase } from "../src/site/write";

const temps: string[] = [];
const tempDir = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); temps.push(d); return d; };
afterEach(() => { for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("maker audit regressions", () => {
  it("B01: frame-quantized boundaries align 24 x 0.23s @ 24fps clips and checkOutput validates pictureS", () => {
    const segments = Array.from({ length: 24 }, (_, i) => ({
      id: `s${i}`, itemId: `it_${i}`, part: null, inS: 0, durationS: 0.23, fit: "cover" as const,
    }));
    const tl = ClipTimelineSchema.parse({ width: 640, height: 360, fps: 24, background: "#000000", segments, overlays: [] });
    const inputs = segments.map((_, i) => ({ path: `/m/${i}.png`, kind: "image" as const, hasAudio: false }));
    const { args, totalS } = buildClipArgs(tl, inputs, [], "/out/clip.mp4");
    const graph = args[args.indexOf("-filter_complex") + 1]!;
    expect(totalS).toBeCloseTo(Math.round(24 * 0.23 * 24) / 24, 6);
    expect(graph).toContain("trim=start_frame=0:end_frame=");
    const shortPic = {
      durationS: totalS, pictureS: totalS - 0.5, width: 640, height: 360, hasVideo: true, hasAudio: true,
      videoCodec: "h264", audioCodec: "aac", pixelFormat: "yuv420p", formatName: "mp4",
    };
    expect(checkOutput(shortPic, 1000, tl, totalS, 50_000_000)).toMatch(/video stream|short|long|duration/i);
  });

  it("B02: runTool catches a throwing onStdout callback, kills child, and rejects cleanly", async () => {
    const p = runTool(process.execPath, ["-e", "console.log('tick'); setTimeout(() => {}, 5000);"], {
      timeoutMs: 3000,
      onStdout: () => { throw new Error("callback boom"); },
    });
    await expect(p).rejects.toThrow("callback boom");
  });

  it("B06: exportSite requires styles.css and preserves previous export directory on failure", () => {
    const root = tempDir("stash-site-export-");
    const revDir = join(root, "r1"), mediaDir = join(root, "media"), outDir = join(root, "out");
    mkdirSync(revDir, { recursive: true });
    mkdirSync(mediaDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "index.html"), "<html>old good export</html>");
    writeFileSync(join(revDir, "index.html"), "<!doctype html><html><head><link rel=\"stylesheet\" href=\"styles.css\"></head><body><h1>New</h1></body></html>");

    expect(() => exportSite(revDir, mediaDir, outDir)).toThrow(/styles\.css/i);
    expect(existsSync(join(outDir, "index.html"))).toBe(true);
    expect(readFileSync(join(outDir, "index.html"), "utf8")).toContain("old good export");
  });

  it("B09: literal data-stash-id in text or comments is not treated as a real duplicate attribute", async () => {
    expect(maxStashCounter('<p data-stash-id="s0002">Example: data-stash-id="s0999"</p><!-- data-stash-id="s0888" -->', 0)).toBe(2);
    const spec = SiteSpecSchema.parse({
      title: "Demo",
      palette: ["#111111", "#ffffff"],
      fontItemIds: [],
      pages: [{
        path: "index", title: "Home",
        sections: [{
          key: "hero", name: "Hero",
          html: `<section><h1>Guide</h1><p>Example: data-stash-id="s0001" and data-stash-id="s0999"</p><!-- data-stash-id="s0001" --></section>`,
        }],
      }],
    });
    let n = 0;
    const rendered = renderSitePages(
      spec,
      { pages: new Set(["index"]), media: () => null, scroll: false, canvas: false },
      () => ({ next: () => `s0${(++n).toString(36).padStart(3, "0")}` }),
    );
    expect(rendered.docs[0]!.html).toContain('Example: data-stash-id="s0001"');
    const base = verifySiteBase({ spec, current: rendered.docs, bindings: { media: {} } });
    expect(base.site.docs[0]!.path).toBe("index");
  });
});
