/**
 * Real ffmpeg renders from small lavfi inputs made in a temp dir (no library media). Skipped when ffmpeg is missing.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClipTimelineSchema, type ClipTimelineInput } from "@stash/schema";
import { ClipInputError, probeMedia, renderClip, resolveFfmpeg, ToolRunError, type OverlayLaunch } from "../src/clip";
import { rasterOverlays } from "../src/clip/overlays";
import { resolveChromium } from "../src/export";

const bins = resolveFfmpeg();
let dir = "";
const ff = (...a: string[]) => execFileSync(bins!.ffmpeg, ["-nostdin", "-loglevel", "error", "-y", ...a]);

/** Overlay launch that returns a transparent PNG made by ffmpeg (no browser needed). */
function pngLaunch(w: number, h: number): OverlayLaunch {
  return async () => ({
    async newPage() {
      return {
        async route() {},
        async setContent() {},
        async screenshot() {
          const p = join(dir, `fake-${w}x${h}.png`);
          if (!existsSync(p)) ff("-f", "lavfi", "-i", `color=c=white@0.5:s=${w}x${h},format=rgba`, "-frames:v", "1", p);
          return execFileSync("/bin/cat", [p]);
        },
      };
    },
    async close() {},
  });
}

describe.skipIf(!bins)("renderClip (real ffmpeg)", () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "clip-render-"));
    ff("-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=3", "-f", "lavfi", "-i", "sine=f=440:d=3", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", join(dir, "v1.mp4"));
    ff("-f", "lavfi", "-i", "testsrc=s=200x300:r=25:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", join(dir, "v2 silent.mp4"));
    ff("-f", "lavfi", "-i", "color=c=red:s=400x300", "-frames:v", "1", join(dir, "still 100%.png"));
  }, 30_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const timeline = (patch: Partial<ClipTimelineInput> = {}) =>
    ClipTimelineSchema.parse({
      width: 640,
      height: 360,
      fps: 30,
      background: "#101010",
      segments: [
        { id: "a", itemId: "it_a", part: null, inS: 0.5, durationS: 2, fit: "cover", muted: false },
        { id: "b", itemId: "it_b", part: null, inS: 0, durationS: 1.5, fit: "contain", transition: "fade" },
        { id: "c", itemId: "it_c", part: null, inS: 0, durationS: 3, fit: "cover" },
      ],
      overlays: [{ id: "o", text: "Stash clip", startS: 0.2, endS: 2.5, fontItemId: null, fontSize: 48, color: "#fdfdfd", position: "bottom" }],
      ...patch,
    });
  const sources = () => [
    { path: join(dir, "v1.mp4"), kind: "video" as const },
    { path: join(dir, "still 100%.png"), kind: "image" as const },
    // 2 s source asked to fill 3 s: the last frame holds.
    { path: join(dir, "v2 silent.mp4"), kind: "video" as const },
  ];

  it("renders a hard cut followed by a fade (audit #37: the concat output feeds xfade)", async () => {
    const t = timeline({
      overlays: [],
      segments: [
        { id: "a", itemId: "it_a", part: null, inS: 0.5, durationS: 2, fit: "cover", muted: false },
        { id: "b", itemId: "it_b", part: null, inS: 0, durationS: 1.5, fit: "contain", transition: "cut" },
        { id: "c", itemId: "it_c", part: null, inS: 0, durationS: 3, fit: "cover", transition: "fade" },
      ] as never,
    });
    const out = await renderClip({ timeline: t, sources: sources(), tmpPath: join(dir, ".r0.tmp.mp4"), finalPath: join(dir, "r0.mp4"), onProgress: () => {} }, { launch: pngLaunch(640, 360) });
    expect(out.expectedS).toBeCloseTo(6);
    const probe = await probeMedia(bins!.ffprobe, join(dir, "r0.mp4"));
    expect(Math.abs(probe.durationS! - 6)).toBeLessThanOrEqual(0.15);
  }, 60_000);

  it("renders an MP4 whose ffprobe duration and size match the timeline", async () => {
    const progress: number[] = [];
    const t = timeline();
    const out = await renderClip(
      { timeline: t, sources: sources(), tmpPath: join(dir, ".r1.tmp.mp4"), finalPath: join(dir, "r1.mp4"), onProgress: (p) => progress.push(p) },
      { launch: pngLaunch(640, 360) },
    );
    expect(out.expectedS).toBeCloseTo(6); // 2 + 1.5 + 3 - 0.5 fade
    const probe = await probeMedia(bins!.ffprobe, join(dir, "r1.mp4"));
    expect(probe).toMatchObject({ width: 640, height: 360, videoCodec: "h264", audioCodec: "aac" });
    expect(Math.abs(probe.durationS! - 6)).toBeLessThanOrEqual(0.1);
    expect(statSync(join(dir, "r1.mp4")).size).toBe(out.bytes);
    expect(progress.at(-1)).toBe(1);
    expect(readdirSync(dir).filter((f) => f.startsWith(".r1"))).toEqual([]); // temp and overlay PNGs removed
  }, 60_000);

  it.skipIf(!resolveChromium())("draws overlays with headless Chromium", async () => {
    const t = timeline({ width: 360, height: 640, segments: [{ id: "a", itemId: "it_a", part: null, inS: 0, durationS: 1, fit: "cover", transition: "cut", muted: true }] });
    const out = await renderClip({ timeline: t, sources: [sources()[1]!], tmpPath: join(dir, ".r2.tmp.mp4"), finalPath: join(dir, "r2.mp4") });
    expect(out).toMatchObject({ width: 360, height: 640 });
    expect(Math.abs(out.durationS - 1)).toBeLessThanOrEqual(0.1);
  }, 60_000);

  it("refuses a trim that starts after the video ends", async () => {
    const t = timeline({ segments: [{ id: "a", itemId: "it_a", part: null, inS: 9, durationS: 1, fit: "cover", transition: "cut", muted: true }], overlays: [] });
    await expect(renderClip({ timeline: t, sources: [sources()[0]!], tmpPath: join(dir, ".r3.tmp.mp4"), finalPath: join(dir, "r3.mp4") })).rejects.toThrow(ClipInputError);
  });

  it("refuses a source whose decoded size is over the limit (audit 2026-12-09 #32)", async () => {
    ff("-f", "lavfi", "-i", "color=c=blue:s=9000x8", "-frames:v", "1", join(dir, "wide.png"));
    const src = sources();
    src[1] = { path: join(dir, "wide.png"), kind: "image" };
    await expect(renderClip({ timeline: timeline({ overlays: [] }), sources: src, tmpPath: join(dir, ".r5.tmp.mp4"), finalPath: join(dir, "r5.mp4") })).rejects.toThrow(/larger than the/);
    expect(existsSync(join(dir, "r5.mp4"))).toBe(false);
  });

  it("stops on abort and leaves no file", async () => {
    const ac = new AbortController();
    const t = timeline({ overlays: [] });
    const p = renderClip({ timeline: t, sources: sources(), tmpPath: join(dir, ".r4.tmp.mp4"), finalPath: join(dir, "r4.mp4"), signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    await expect(p).rejects.toBeInstanceOf(ToolRunError);
    expect(existsSync(join(dir, "r4.mp4"))).toBe(false);
    expect(existsSync(join(dir, ".r4.tmp.mp4"))).toBe(false);
  });

  it("answers unavailable when ffmpeg is missing", async () => {
    await expect(renderClip({ timeline: timeline(), sources: sources(), tmpPath: join(dir, ".x.mp4"), finalPath: join(dir, "x.mp4") }, { bins: null })).rejects.toThrow(/not installed/);
  });
});

describe("rasterOverlays budget and cancel (audit 2026-12-09 #33, #34)", () => {
  const ov = [{ text: "a", fontSize: 40, color: "#fff", position: "bottom", startS: 0, endS: 1 }] as never;
  let closed = 0;
  const hanging: OverlayLaunch = async () => ({
    newPage: async () => ({
      route: async () => undefined,
      setContent: () => new Promise<void>(() => undefined),
      screenshot: async () => Buffer.alloc(0),
    }),
    close: async () => void closed++,
  });

  it("refuses to start once cancelled and still closes nothing it did not open", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(rasterOverlays(ov, { width: 64, height: 64 }, ["/nope"], new Map(), { launch: hanging, executablePath: "/fake", signal: ac.signal })).rejects.toMatchObject({ reason: "aborted" });
  });

  it("closes the browser when the signal fires mid-render", async () => {
    const ac = new AbortController();
    const before = closed;
    const p = rasterOverlays(ov, { width: 64, height: 64 }, ["/nope"], new Map(), { launch: hanging, executablePath: "/fake", signal: ac.signal, timeoutMs: 200 });
    setTimeout(() => ac.abort(), 20);
    // The fake setContent never settles, so only the deadline can end it; the abort must already have closed the browser.
    await Promise.race([p.catch(() => undefined), new Promise((r) => setTimeout(r, 100))]);
    expect(closed).toBeGreaterThan(before);
  });
});
