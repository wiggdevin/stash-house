// @vitest-environment node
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
const clip = join(dir, "clip.mp4"), thirty = join(dir, "thirty.mp4"), empty = join(dir, "empty.mp4");
execFileSync("/opt/homebrew/bin/ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x36:r=10:d=2", "-vf", "drawbox=x='mod(t*40,64)':y=10:w=8:h=8:c=white:t=fill,drawbox=x=0:y=0:w=iw:h=ih:c=red:t=fill:enable='eq(n,10)'", "-pix_fmt", "yuv420p", clip], { timeout: 30_000, killSignal: "SIGKILL" });
execFileSync("/opt/homebrew/bin/ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=64x36:r=30:d=2", "-pix_fmt", "yuv420p", thirty], { timeout: 30_000, killSignal: "SIGKILL" });
writeFileSync(empty, new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32, 0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76]));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("sampleMotionResult & sampleMotion", () => {
  it("samples clips, windows, fractional fps, empty/broken files, and abort signal", async () => {
    const r = await sampleMotionResult(clip);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(inspectImage(r.jpeg)?.mime).toBe("image/jpeg");
      expect(r.motion).toMatchObject({ coverage: "clip", analyzedFrames: 20 });
      expect(r.motion.largestChangesMs).toContain(1000);
    }
    expect(await sampleMotionResult(clip, { startMs: 1000, endMs: 1050 })).toMatchObject({ ok: true, motion: { frameTimesMs: [1000], coverage: "window", analyzedFrames: 1 } });
    expect(await sampleMotionResult(clip, { startMs: 1010, endMs: 1050 })).toEqual({ ok: false, reason: "window_empty" });
    expect(await sampleMotionResult(clip, { startMs: 5000, endMs: 6000 })).toEqual({ ok: false, reason: "window_empty" });
    expect(await sampleMotionResult(empty)).toEqual({ ok: false, reason: "failed" });
    expect(await sampleMotionResult(empty, { startMs: 0, endMs: 1000 })).toEqual({ ok: false, reason: "failed" });

    for (const [win, times] of [[{ startMs: 0, endMs: 67 }, [0, 33, 66]], [{ startMs: 1000, endMs: 1067 }, [1000, 1033, 1066]]] as const) {
      const wr = await sampleMotionResult(thirty, win);
      expect(wr).toMatchObject({ ok: true, motion: { coverage: "window", frameTimesMs: times } });
      if (wr.ok) {
        expect(wr.motion.frameTimesMs.every((t) => t >= win.startMs && t < win.endMs)).toBe(true);
        expect(wr.motion.largestChangesMs.every((t) => t >= win.startMs && t < win.endMs)).toBe(true);
      }
    }
    expect((await samples.sampleMotion(thirty, { startMs: 0, endMs: 67 }))?.motion.frameTimesMs).toEqual([0, 33, 67]);
    const ctrl = new AbortController(); ctrl.abort();
    await expect(sampleMotionResult(clip, undefined, ctrl.signal)).rejects.toThrow();
    expect(await samples.sampleMotion(clip, { startMs: 5000, endMs: 6000 })).toBeNull();
    await expect(samples.sampleMotion(empty)).rejects.toThrow();
    expect((await samples.sampleMotion(clip))?.motion).toMatchObject({ coverage: "clip" });
  });
});
