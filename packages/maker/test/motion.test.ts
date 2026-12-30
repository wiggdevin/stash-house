import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MOTION_DEFAULTS, MOTION_LIMITS, planPreset, poseAt, presetSteps, type AnimStep } from "@stash/schema";
import { testFfmpeg } from "./render-tools";
import type { BrowserLike, Launch, RouteLike } from "../src/export";
import { checkMotionOutput, encodeArgs, evenSize, frameCount, frameFile, framePage, MOTION_FRAME_CAP, MotionRenderError, MotionUnavailableError, parseCounted, renderMotion, renderSequence, type CountedProbe } from "../src/motion";

const origin = "http://127.0.0.1:5530";

function measure(steps: readonly AnimStep[], fps: 24 | 30, durationS: number = MOTION_DEFAULTS.durationS) {
  const poses = Array.from({ length: frameCount(durationS, fps) }, (_, i) => poseAt(steps, Math.round((i / fps) * 1000) / 1000));
  return [...new Set(steps.map((s) => s.prop))].map((prop) => {
    const travel = poses.slice(1).map((p, i) => p[prop] - poses[i]![prop]);
    const changes = travel.map((d, i) => Math.abs(d - (travel[i - 1] ?? 0)));
    return { prop, travel, first: travel[0]!, peak: Math.max(...changes), excludingStart: Math.max(...changes.slice(1)), reversal: travel.some((d) => d > 0) && travel.some((d) => d < 0), late: steps.filter((s) => s.prop === prop && s.t + s.dur > durationS) };
  });
}

describe("motion helpers & sampling", () => {
  it("counts frames, names pages/files, builds argv, parses and checks probe output", () => {
    expect([frameCount(2, 30), frameCount(15, 30), frameCount(0.01, 24)]).toEqual([60, MOTION_FRAME_CAP, 1]);
    expect(framePage(origin, "c 1", "f/2", 1 / 3)).toBe(`${origin}/export/frame/c%201/f%2F2?t=0.333`);
    expect(framePage(origin, "c", "f", 0, "ab".repeat(16))).toBe(`${origin}/export/frame/c/f?t=0&snap=${"ab".repeat(16)}`);
    expect([frameFile(0), frameFile(449), evenSize(1919), evenSize(1080)]).toEqual(["00001.png", "00450.png", 1920, 1080]);
    const a = encodeArgs({ dir: "/d", fps: 24, out: "/o.mp4", maxBytes: 1000 });
    expect([a[a.indexOf("-framerate") + 1], a[a.indexOf("-i") + 1], a[a.indexOf("-fs") + 1], a.includes("-an"), ...a.slice(-3)]).toEqual(["24", "/d/%05d.png", "1000", true, "-progress", "pipe:1", "/o.mp4"]);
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

  describe.each(MOTION_LIMITS.fps)("motion samples at %i fps", (fps) => {
    it("eases slide out, holds opacity cut, and joins linear motion at 300 px/s", () => {
      const slide = presetSteps("slide-in-left");
      expect(slide).toEqual([{ prop: "opacity", from: 0, to: 1, t: 0, dur: 0.5, ease: "easeOutExpo" }, { prop: "x", from: -120, to: 0, t: 0, dur: 0.65, ease: "easeOut" }]);
      const samples = measure(slide, fps), x = samples.find((m) => m.prop === "x")!;
      expect(samples.flatMap((m) => m.late)).toEqual([]);
      expect(x.peak).toBeLessThan(fps === 24 ? 12.66 : 10.02);
      expect(x.excludingStart).toBeLessThan(fps === 24 ? 1.53 : 0.94);
      expect([x.reversal, poseAt(slide, 0).x, poseAt(slide, 0.65).x]).toEqual([false, -120, 0]);
      const cutSteps = presetSteps("hold-then-cut");
      expect(cutSteps.find((s) => s.prop === "opacity")).toEqual({ prop: "opacity", from: 0, to: 1, t: 0.4, dur: 0.05, ease: "linear" });
      const cut = measure(cutSteps, fps).find((m) => m.prop === "opacity")!;
      expect(cut.travel.filter((d) => d !== 0)).toHaveLength(2);
      expect(cut.peak).toBeCloseTo(0.66);
      const [move] = measure([{ prop: "x", from: 0, to: 150, t: 0, dur: 0.5, ease: "linear" }, { prop: "x", from: 150, to: 300, t: 0.5, dur: 0.5, ease: "linear" }], fps);
      for (const d of move!.travel.slice(0, fps)) expect(Math.abs(d - 300 / fps)).toBeLessThan(0.301);
      expect(move!.travel[fps]).toBe(0);
    });
  });

  it("counts late stagger steps by layer on a five-second frame", () => {
    const result = planPreset("stagger-fade", Array.from({ length: 48 }, (_, i) => String(i)));
    if (!result.ok) throw new Error(result.error);
    const late = result.plan.map(({ steps }) => measure(steps, 30).flatMap((m) => m.late));
    expect([late.filter((s) => s.length).length, late.flat().length, Math.max(...late.flat().map((s) => s.t + s.dur))]).toEqual([3, 5, 5.25]);
  });
});

function fakeBrowser(o: { status?: (i: number) => number; png?: (i: number) => Buffer; hangAt?: number } = {}) {
  const seen = { urls: [] as string[], closed: 0, blocked: [] as string[], js: [] as boolean[] };
  const launch: Launch = async () => ({
    async newPage(opts) {
      seen.js.push(opts.javaScriptEnabled);
      let handler: ((r: RouteLike) => Promise<void> | void) | undefined, i = -1;
      return {
        async route(_p, h) { handler = h; },
        async goto(url) {
          i++; seen.urls.push(url);
          for (const u of [url, "https://fonts.example.com/x.woff2"]) await handler!({ request: () => ({ url: () => u }), abort: async () => void seen.blocked.push(u), continue: async () => undefined });
          if (o.hangAt === i) await new Promise((r) => setTimeout(r, 10_000));
          return { status: () => o.status?.(i) ?? 200 };
        },
        async screenshot() { return o.png?.(i) ?? Buffer.from([i]); },
        async pdf() { return Buffer.alloc(0); },
      };
    },
    async close() { seen.closed++; },
  } as BrowserLike);
  return { launch, seen };
}

describe("renderSequence (fake browser)", () => {
  let dir = "";
  beforeAll(() => void (dir = mkdtempSync(join(tmpdir(), "motion-seq-"))));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const base = () => ({ origin, canvasId: "c", frameId: "f", width: 64, height: 36, fps: 30, frames: 3, dir, deadline: Date.now() + 10_000 });

  it("loads ?t=i/fps with scripts off, writes PNGs, blocks remote requests, closes", async () => {
    const { launch, seen } = fakeBrowser(), counts: number[] = [];
    const out = await renderSequence({ ...base(), onFrame: (n) => counts.push(n) }, { launch, executablePath: "/fake" });
    expect(seen.urls.map((u) => new URL(u).searchParams.get("t"))).toEqual(["0", "0.033", "0.067"]);
    expect([seen.js, readdirSync(dir).sort(), readFileSync(join(dir, "00003.png")), counts, seen.closed]).toEqual([[false], ["00001.png", "00002.png", "00003.png"], Buffer.from([2]), [1, 2, 3], 1]);
    expect(out.blocked).toContain("https://fonts.example.com/x.woff2");
  });

  it("handles HTTP error, bad input, cancel, scratch cap and deadline", async () => {
    const errB = fakeBrowser({ status: (i) => (i === 1 ? 404 : 200) });
    await expect(renderSequence(base(), { launch: errB.launch, executablePath: "/fake" })).rejects.toThrow(/frame 2 of 3.*HTTP 404/);
    expect(errB.seen.closed).toBeGreaterThanOrEqual(1);

    const { launch, seen } = fakeBrowser(), deps = { launch, executablePath: "/fake" };
    await expect(renderSequence({ ...base(), frames: MOTION_FRAME_CAP + 1 }, deps)).rejects.toThrow(/1 to 450 frames/);
    await expect(renderSequence({ ...base(), fps: 25 }, deps)).rejects.toThrow(/fps must be/);
    await expect(renderSequence({ ...base(), width: 1.5 }, deps)).rejects.toBeInstanceOf(MotionRenderError);
    await expect(renderSequence({ ...base(), origin: "https://example.com" }, deps)).rejects.toThrow(/loopback/);
    await expect(renderSequence(base(), { launch, executablePath: null })).rejects.toBeInstanceOf(MotionUnavailableError);
    expect(seen.urls).toEqual([]);

    const hang = fakeBrowser({ hangAt: 1 }), ac = new AbortController();
    await expect(renderSequence({ ...base(), signal: ac.signal, onFrame: () => ac.abort() }, { launch: hang.launch, executablePath: "/fake" })).rejects.toThrow(/render cancelled/);
    expect(hang.seen.closed).toBeGreaterThanOrEqual(1);

    const own = mkdtempSync(join(tmpdir(), "motion-cap-")), capB = fakeBrowser();
    await expect(renderSequence({ ...base(), dir: own }, { launch: capB.launch, executablePath: "/fake", maxScratchBytes: 2 })).rejects.toThrow(/frame images passed/);
    expect(readdirSync(own).sort()).toEqual(["00001.png", "00002.png"]);
    rmSync(own, { recursive: true, force: true });
    expect(capB.seen.closed).toBeGreaterThanOrEqual(1);

    await expect(renderSequence({ ...base(), deadline: Date.now() - 1 }, deps)).rejects.toThrow(/ran out of time/);
  });
});

const bins = testFfmpeg();
describe.skipIf(!bins)("renderMotion (fake browser, real ffmpeg)", { timeout: 60_000 }, () => {
  let dir = "";
  const pngs: Buffer[] = [];
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "motion-enc-"));
    for (const [i, c] of ["red", "blue"].entries()) {
      const p = join(dir, `src-${i}.png`);
      execFileSync(bins!.ffmpeg, ["-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=${c}:s=63x36,format=rgb24`, "-frames:v", "1", p], { timeout: 30_000, killSignal: "SIGKILL" });
      pngs.push(readFileSync(p));
    }
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("captures and encodes H.264, reports progress, cleans up, and enforces byte cap", async () => {
    const { launch } = fakeBrowser({ png: (i) => pngs[i % 2]! }), progress: number[] = [], framesDir = join(dir, ".frames-a");
    const out = await renderMotion({ origin, canvasId: "c", frameId: "f", width: 63, height: 36, durationS: 0.5, fps: 30, framesDir, tmpPath: join(dir, "a.tmp.mp4"), finalPath: join(dir, "a.mp4"), onProgress: (p) => progress.push(p) }, { launch, executablePath: "/fake", bins });
    expect(out).toMatchObject({ path: join(dir, "a.mp4"), frames: 15, width: 64, height: 36 });
    expect(execFileSync(bins!.ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_range,color_space,color_transfer,color_primaries", "-of", "csv=p=0", out.path], { timeout: 30_000, killSignal: "SIGKILL" }).toString().trim()).toBe("tv,bt709,bt709,bt709");
    expect(Math.abs(out.durationS - 0.5)).toBeLessThan(0.05);
    expect([existsSync(framesDir), existsSync(join(dir, "a.tmp.mp4")), progress.at(-1)]).toEqual([false, false, 1]);
    expect(progress.every((p, i) => i === 0 || p >= progress[i - 1]!)).toBe(true);

    const f2 = join(dir, ".frames-b");
    await expect(renderMotion({ origin, canvasId: "c", frameId: "f", width: 63, height: 36, durationS: 0.5, fps: 30, framesDir: f2, tmpPath: join(dir, "b.tmp.mp4"), finalPath: join(dir, "b.mp4") }, { launch, executablePath: "/fake", bins, maxBytes: 200 })).rejects.toThrow();
    expect([existsSync(f2), existsSync(join(dir, "b.tmp.mp4")), existsSync(join(dir, "b.mp4"))]).toEqual([false, false, false]);
  });
});
