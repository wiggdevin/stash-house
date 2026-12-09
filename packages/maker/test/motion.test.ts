/**
 * Motion render engine (M2): pure helpers, the frame capture with a fake browser, and one real ffmpeg encode of
 * lavfi-made PNGs (skipped when ffmpeg is missing). No Chromium and no library media.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveFfmpeg } from "../src/clip";
import type { BrowserLike, Launch, RouteLike } from "../src/export";
import {
  checkMotionOutput,
  encodeArgs,
  evenSize,
  frameCount,
  frameFile,
  framePage,
  MOTION_FRAME_CAP,
  MotionRenderError,
  MotionUnavailableError,
  parseCounted,
  renderMotion,
  renderSequence,
  type CountedProbe,
} from "../src/motion";

const origin = "http://127.0.0.1:5530";

describe("motion helpers", () => {
  it("counts frames and names the page and files", () => {
    expect(frameCount(2, 30)).toBe(60);
    expect(frameCount(15, 30)).toBe(MOTION_FRAME_CAP);
    expect(frameCount(0.01, 24)).toBe(1);
    expect(framePage(origin, "c 1", "f/2", 1 / 3)).toBe(`${origin}/export/frame/c%201/f%2F2?t=0.333`);
    expect(framePage(origin, "c", "f", 0, "ab".repeat(16))).toBe(`${origin}/export/frame/c/f?t=0&snap=${"ab".repeat(16)}`);
    expect(frameFile(0)).toBe("00001.png");
    expect(frameFile(449)).toBe("00450.png");
    expect([evenSize(1919), evenSize(1080)]).toEqual([1920, 1080]);
  });

  it("builds a fixed ffmpeg argv with the size cap and progress on stdout", () => {
    const a = encodeArgs({ dir: "/d", fps: 24, out: "/o.mp4", maxBytes: 1000 });
    expect(a.slice(a.indexOf("-framerate"), a.indexOf("-framerate") + 2)).toEqual(["-framerate", "24"]);
    expect(a[a.indexOf("-i") + 1]).toBe("/d/%05d.png");
    expect(a[a.indexOf("-fs") + 1]).toBe("1000");
    expect(a).toContain("-an");
    expect(a.slice(-3)).toEqual(["-progress", "pipe:1", "/o.mp4"]);
  });

  it("parses ffprobe counts and checks the output", () => {
    const p = parseCounted({ streams: [{ codec_name: "h264", width: 1920, height: 1080, nb_read_frames: "60" }], format: { duration: "2.000000" } });
    expect(p).toEqual({ codec: "h264", width: 1920, height: 1080, frames: 60, durationS: 2 });
    expect(parseCounted({ streams: [{ nb_read_frames: "N/A" }] }).frames).toBeNull();
    const want = { width: 1919, height: 1080, fps: 30, frames: 60, maxBytes: 1000 };
    expect(checkMotionOutput(p, 500, want)).toBeNull();
    const bad = (o: Partial<CountedProbe>) => checkMotionOutput({ ...p, ...o }, 500, want);
    expect(bad({ codec: "vp9" })).toMatch(/H\.264/);
    expect(bad({ width: 1919 })).toMatch(/expected 1920x1080/);
    expect(bad({ frames: 59 })).toMatch(/59 frames, expected 60/);
    expect(bad({ durationS: 2.5 })).toMatch(/expected 2\.00 s/);
    expect(checkMotionOutput(p, 1000, want)).toMatch(/limit/);
  });
});

/** A browser that answers every page with `status` and a PNG from `png(i)`. */
function fakeBrowser(o: { status?: (i: number) => number; png?: (i: number) => Buffer; hangAt?: number } = {}) {
  const seen = { urls: [] as string[], closed: 0, blocked: [] as string[], js: [] as boolean[] };
  const launch: Launch = async () => {
    const browser: BrowserLike = {
      async newPage(opts) {
        seen.js.push(opts.javaScriptEnabled);
        let handler: ((r: RouteLike) => Promise<void> | void) | undefined;
        let i = -1;
        return {
          async route(_p, h) {
            handler = h;
          },
          async goto(url) {
            i++;
            seen.urls.push(url);
            for (const u of [url, "https://fonts.example.com/x.woff2"]) {
              await handler!({ request: () => ({ url: () => u }), abort: async () => void seen.blocked.push(u), continue: async () => undefined });
            }
            if (o.hangAt === i) await new Promise((r) => setTimeout(r, 10_000));
            return { status: () => o.status?.(i) ?? 200 };
          },
          async screenshot() {
            return o.png?.(i) ?? Buffer.from([i]);
          },
          async pdf() {
            return Buffer.alloc(0);
          },
        };
      },
      async close() {
        seen.closed++;
      },
    };
    return browser;
  };
  return { launch, seen };
}

describe("renderSequence (fake browser)", () => {
  let dir = "";
  beforeAll(() => void (dir = mkdtempSync(join(tmpdir(), "motion-seq-"))));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const base = () => ({ origin, canvasId: "c", frameId: "f", width: 64, height: 36, fps: 30, frames: 3, dir, deadline: Date.now() + 10_000 });

  it("loads ?t=i/fps once a frame with scripts off, writes 00001.png…, blocks remote requests, closes", async () => {
    const { launch, seen } = fakeBrowser();
    const counts: number[] = [];
    const out = await renderSequence({ ...base(), onFrame: (n) => counts.push(n) }, { launch, executablePath: "/fake" });
    expect(seen.urls.map((u) => new URL(u).searchParams.get("t"))).toEqual(["0", "0.033", "0.067"]);
    expect(seen.js).toEqual([false]);
    expect(readdirSync(dir).sort()).toEqual(["00001.png", "00002.png", "00003.png"]);
    expect(readFileSync(join(dir, "00003.png"))).toEqual(Buffer.from([2]));
    expect(counts).toEqual([1, 2, 3]);
    expect(out.blocked).toContain("https://fonts.example.com/x.woff2");
    expect(seen.closed).toBe(1);
  });

  it("fails on an HTTP error page and still closes the browser", async () => {
    const { launch, seen } = fakeBrowser({ status: (i) => (i === 1 ? 404 : 200) });
    await expect(renderSequence(base(), { launch, executablePath: "/fake" })).rejects.toThrow(/frame 2 of 3.*HTTP 404/);
    expect(seen.closed).toBeGreaterThanOrEqual(1);
  });

  it("refuses bad input before launching", async () => {
    const { launch, seen } = fakeBrowser();
    const deps = { launch, executablePath: "/fake" };
    await expect(renderSequence({ ...base(), frames: MOTION_FRAME_CAP + 1 }, deps)).rejects.toThrow(/1 to 450 frames/);
    await expect(renderSequence({ ...base(), fps: 25 }, deps)).rejects.toThrow(/fps must be/);
    await expect(renderSequence({ ...base(), width: 1.5 }, deps)).rejects.toBeInstanceOf(MotionRenderError);
    await expect(renderSequence({ ...base(), origin: "https://example.com" }, deps)).rejects.toThrow(/loopback/);
    await expect(renderSequence(base(), { launch, executablePath: null })).rejects.toBeInstanceOf(MotionUnavailableError);
    expect(seen.urls).toEqual([]);
  });

  it("a cancel during a page load closes the browser and fails as cancelled", async () => {
    const { launch, seen } = fakeBrowser({ hangAt: 1 });
    const ac = new AbortController();
    const run = renderSequence({ ...base(), signal: ac.signal, onFrame: () => ac.abort() }, { launch, executablePath: "/fake" });
    await expect(run).rejects.toThrow(/render cancelled/);
    expect(seen.closed).toBeGreaterThanOrEqual(1);
  });

  it("stops once the frame images pass the scratch cap, before writing the frame that crosses it (3z W6)", async () => {
    const { launch, seen } = fakeBrowser();
    const own = mkdtempSync(join(tmpdir(), "motion-cap-"));
    await expect(renderSequence({ ...base(), dir: own }, { launch, executablePath: "/fake", maxScratchBytes: 2 })).rejects.toThrow(/frame images passed/);
    expect(readdirSync(own).sort()).toEqual(["00001.png", "00002.png"]);
    rmSync(own, { recursive: true, force: true });
    expect(seen.closed).toBeGreaterThanOrEqual(1);
  });

  it("stops when the deadline has passed", async () => {
    const { launch } = fakeBrowser();
    await expect(renderSequence({ ...base(), deadline: Date.now() - 1 }, { launch, executablePath: "/fake" })).rejects.toThrow(/ran out of time/);
  });
});

const bins = resolveFfmpeg();

describe.skipIf(!bins)("renderMotion (fake browser, real ffmpeg)", () => {
  let dir = "";
  const pngs: Buffer[] = [];
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "motion-enc-"));
    // Two colours so the frames differ; an odd width checks the even-size pad.
    for (const [i, c] of ["red", "blue"].entries()) {
      const p = join(dir, `src-${i}.png`);
      execFileSync(bins!.ffmpeg, ["-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=${c}:s=63x36`, "-frames:v", "1", p]);
      pngs.push(readFileSync(p));
    }
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("captures 15 frames, encodes a checked 0.5 s H.264, reports progress to 1 and removes the PNGs", async () => {
    const { launch } = fakeBrowser({ png: (i) => pngs[i % 2]! });
    const progress: number[] = [];
    const framesDir = join(dir, ".frames-a");
    const out = await renderMotion(
      { origin, canvasId: "c", frameId: "f", width: 63, height: 36, durationS: 0.5, fps: 30, framesDir, tmpPath: join(dir, "a.tmp.mp4"), finalPath: join(dir, "a.mp4"), onProgress: (p) => progress.push(p) },
      { launch, executablePath: "/fake", bins },
    );
    expect(out).toMatchObject({ path: join(dir, "a.mp4"), frames: 15, width: 64, height: 36 });
    expect(Math.abs(out.durationS - 0.5)).toBeLessThan(0.05);
    expect(existsSync(framesDir)).toBe(false);
    expect(existsSync(join(dir, "a.tmp.mp4"))).toBe(false);
    expect(progress.at(-1)).toBe(1);
    expect(progress.every((p, i) => i === 0 || p >= progress[i - 1]!)).toBe(true);
  });

  it("a size over the byte cap fails and leaves no temp or final file", async () => {
    const { launch } = fakeBrowser({ png: (i) => pngs[i % 2]! });
    const framesDir = join(dir, ".frames-b");
    await expect(
      renderMotion(
        { origin, canvasId: "c", frameId: "f", width: 63, height: 36, durationS: 0.5, fps: 30, framesDir, tmpPath: join(dir, "b.tmp.mp4"), finalPath: join(dir, "b.mp4") },
        { launch, executablePath: "/fake", bins, maxBytes: 200 },
      ),
    ).rejects.toThrow();
    expect([existsSync(framesDir), existsSync(join(dir, "b.tmp.mp4")), existsSync(join(dir, "b.mp4"))]).toEqual([false, false, false]);
  });
});
