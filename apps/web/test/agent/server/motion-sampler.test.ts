// @vitest-environment node
// sampleMotionResult: the typed sampler behind view_live_motion. A window that ffmpeg decodes without error but that
// holds no frame is window_empty; a file that cannot be decoded is failed; sampleMotion keeps its null for both.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const samples = (await import("@/agent-server/motion-samples")) as unknown as Record<string, unknown> & typeof import("@/agent-server/motion-samples");
type Result = { ok: true; jpeg: Buffer; motion: { frameTimesMs: number[]; largestChangesMs: number[]; coverage: string; analyzedFrames: number } } | { ok: false; reason: string };
const sampleMotionResult = (...a: unknown[]) => (samples.sampleMotionResult as (...a: unknown[]) => Promise<Result>)(...a);
const { inspectImage } = await import("@/agent-server/providers/types");

const dir = mkdtempSync(join(process.env.STASH_DB ? join(process.env.STASH_DB, "..") : tmpdir(), "motion-sampler-"));
const clip = join(dir, "clip.mp4");
execFileSync("/opt/homebrew/bin/ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x36:r=10:d=2", "-vf",
  "drawbox=x='mod(t*40,64)':y=10:w=8:h=8:c=white:t=fill,drawbox=x=0:y=0:w=iw:h=ih:c=red:t=fill:enable='eq(n,10)'", "-pix_fmt", "yuv420p", clip]);
// 30 fps: frames at 0, 33.333, 66.667 ms ... (fractional milliseconds).
const thirty = join(dir, "thirty.mp4");
execFileSync("/opt/homebrew/bin/ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=64x36:r=30:d=2", "-pix_fmt", "yuv420p", thirty]);
const empty = join(dir, "empty.mp4");
writeFileSync(empty, new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32, 0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76]));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("sampleMotionResult", () => {
  it("samples a whole clip and finds the one-frame flash", async () => {
    const r = await sampleMotionResult(clip);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(inspectImage(r.jpeg)?.mime).toBe("image/jpeg");
    expect(r.motion).toMatchObject({ coverage: "clip", analyzedFrames: 20 });
    expect(r.motion.largestChangesMs).toContain(1000);
  });

  it("samples a one-frame window", async () => {
    const r = await sampleMotionResult(clip, { startMs: 1000, endMs: 1050 });
    expect(r).toMatchObject({ ok: true, motion: { frameTimesMs: [1000], coverage: "window", analyzedFrames: 1 } });
  });

  it("calls a decodable window without a frame window_empty, and an undecodable file failed", async () => {
    expect(await sampleMotionResult(clip, { startMs: 1010, endMs: 1050 })).toEqual({ ok: false, reason: "window_empty" });
    expect(await sampleMotionResult(clip, { startMs: 5000, endMs: 6000 })).toEqual({ ok: false, reason: "window_empty" });
    expect(await sampleMotionResult(empty)).toEqual({ ok: false, reason: "failed" });
    expect(await sampleMotionResult(empty, { startMs: 0, endMs: 1000 })).toEqual({ ok: false, reason: "failed" });
  });

  it("keeps every reported time of a fractional frame rate inside the half-open window (floored to whole ms)", async () => {
    for (const [window, times] of [[{ startMs: 0, endMs: 67 }, [0, 33, 66]], [{ startMs: 1000, endMs: 1067 }, [1000, 1033, 1066]]] as const) {
      const r = await sampleMotionResult(thirty, window);
      expect(r, JSON.stringify(window)).toMatchObject({ ok: true, motion: { coverage: "window", frameTimesMs: times } });
      if (!r.ok) continue;
      expect(r.motion.frameTimesMs.every((t) => t >= window.startMs && t < window.endMs)).toBe(true);
      expect(r.motion.largestChangesMs.every((t) => t >= window.startMs && t < window.endMs)).toBe(true);
    }
    // sampleMotion (view_items) keeps its rounding unchanged.
    expect((await samples.sampleMotion(thirty, { startMs: 0, endMs: 67 }))?.motion.frameTimesMs).toEqual([0, 33, 67]);
  });

  it("stops when its signal aborts", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(sampleMotionResult(clip, undefined, ctrl.signal)).rejects.toThrow();
  });

  it("leaves sampleMotion's null for an empty window and a broken file", async () => {
    expect(await samples.sampleMotion(clip, { startMs: 5000, endMs: 6000 })).toBeNull();
    await expect(samples.sampleMotion(empty)).rejects.toThrow();
    expect((await samples.sampleMotion(clip))?.motion).toMatchObject({ coverage: "clip" });
  });
});
