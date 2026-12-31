import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openVideo, sizeFor, streamFrames } from "../../src/motion-studio/measure/decode";
import { measureVideo } from "../../src/motion-studio/measure";
import { bins, ffmpeg, rawClip, workDir } from "./fixture";

describe.skipIf(!bins)("motion studio decode (real ffmpeg)", { timeout: 60_000 }, () => {
  const work = workDir(), clip = work.path("clip.mp4");
  beforeAll(() => { ffmpeg("-f", "lavfi", "-i", "color=c=red:s=160x90:r=25:d=2,drawbox=x=40:y=20:w=20:h=20:color=white:t=fill:enable='gte(t,1)'", "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", "-c:v", "libx264", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv", clip); }, 60_000);
  afterAll(work.clean);

  it("gives one time per frame and hands every frame over in order", async () => {
    const v = await openVideo(clip); let n = 0;
    expect([v.width, v.height, v.times.length, v.times[0], v.matrix, v.matrixTagged]).toEqual([160, 90, 50, 0, "bt709", true]);
    expect(v.durationMs).toBeCloseTo(2000, 3); expect(v.times[7]).toBeCloseTo(280, 6);
    for await (const f of streamFrames(v, { width: 80, height: sizeFor(v, 80).h, pix: "gray" })) { expect([f.index, f.timeMs, f.data.length]).toEqual([n, v.times[n], 80 * sizeFor(v, 80).h]); n++; }
    expect(n).toBe(50);
  });
  it("reads each file's colours with its own matrix, and says when the file names none", async () => {
    const red = async (file: string) => { const v = await openVideo(file); for await (const f of streamFrames(v, { width: 160, height: 90, pix: "rgb24" })) return { v, rgb: [...f.data.subarray(89 * 160 * 3, 89 * 160 * 3 + 3)] }; throw new Error("no frame"); };
    const bt601 = work.path("bt601.mp4"), bare = work.path("bare.mp4"), source = ["-f", "lavfi", "-i", "color=c=red:s=160x90:r=25:d=0.2"];
    ffmpeg(...source, "-vf", "scale=out_color_matrix=bt601:out_range=tv,format=yuv420p", "-c:v", "libx264", "-colorspace", "smpte170m", bt601);
    ffmpeg(...source, "-vf", "scale=out_color_matrix=bt709:out_range=tv,setparams=colorspace=unknown,format=yuv420p", "-c:v", "libx264", bare);
    for (const [file, matrix, tagged] of [[clip, "bt709", true], [bt601, "bt601", true], [bare, "bt709", false]] as const) {
      const { v, rgb } = await red(file); expect([v.matrix, v.matrixTagged]).toEqual([matrix, tagged]);
      expect(Math.abs(rgb[0]! - 255)).toBeLessThan(5); expect(rgb[1]).toBeLessThan(5); expect(rgb[2]).toBeLessThan(5);
    }
  });
  it("counts times from the first frame when the container starts late", async () => {
    const late = work.path("late.mp4"); ffmpeg("-itsoffset", "0.4", "-i", clip, "-c", "copy", late);
    const v = await openVideo(late); expect(v.times[0]).toBe(0); expect(v.times[5]).toBeCloseTo(200, 6);
  });
  it("refuses files over a limit and stops when cancelled", async () => {
    await expect(openVideo(clip, { limits: { maxDurationMs: 1000 } })).rejects.toMatchObject({ reason: "too_long" });
    await expect(openVideo(clip, { limits: { maxFrames: 10 } })).rejects.toMatchObject({ reason: "too_long" });
    await expect(openVideo(clip, { limits: { maxBytes: 10 } })).rejects.toMatchObject({ reason: "too_large" });
    await expect(openVideo(clip, { limits: { maxPixels: 100 } })).rejects.toMatchObject({ reason: "too_large" });
    // Counted as it is shown: 160x90 with pixels four times as wide as they are high.
    const wide = work.path("wide.mp4"); ffmpeg("-i", clip, "-vf", "setsar=4", "-c:v", "libx264", wide); expect((await openVideo(wide)).width).toBe(640); await expect(openVideo(wide, { limits: { maxPixels: 40_000 } })).rejects.toMatchObject({ reason: "too_large" });
    await expect(openVideo("clip.mp4")).rejects.toMatchObject({ reason: "failed" });
    await expect(openVideo(clip, { bins: null as never })).rejects.toMatchObject({ reason: "unavailable" });
    const stop = new AbortController(), v = await openVideo(clip); let seen = 0;
    await expect((async () => { for await (const f of streamFrames(v, { width: 80, height: 46, pix: "gray" }, { signal: stop.signal })) { seen = f.index; if (f.index === 3) stop.abort(); } })()).rejects.toMatchObject({ reason: "cancelled" });
    expect(seen).toBe(3);
  });
  it("refuses a damaged file, and keeps to one deadline over all its steps", async () => {
    const { readFileSync, writeFileSync } = await import("node:fs"), good = rawClip(work.path("good.mp4"), { secs: 2 }, (p, t) => p(40 + t / 10, 90, 120, 90, 200)), bytes = readFileSync(good), at = bytes.indexOf("mdat") + 1500; for (let i = 0; i < 40; i++) bytes[at + i]! ^= 0x5a; writeFileSync(work.path("bad.mp4"), bytes);
    const read = async (file: string, until?: number) => { let n = 0; for await (const _ of streamFrames(await openVideo(file, { until }), { width: 80, height: 46, pix: "gray" }, { until })) n++; return n; };
    expect(await read(good)).toBe(48); await expect(read(work.path("bad.mp4"))).rejects.toMatchObject({ message: "the video is damaged: part of it could not be read" }); await expect(read(good, Date.now() - 1)).rejects.toMatchObject({ reason: "timeout" });
  });
  /** The real tools, with something done first. */
  const before = async (name: string, first: { ffmpeg?: string; ffprobe?: string }) => { const { writeFileSync } = await import("node:fs"), make = (tool: "ffmpeg" | "ffprobe") => { const file = work.path(`${name}-${tool}`); writeFileSync(file, `#!/bin/sh\n${first[tool] ?? ":"}\nexec '${bins![tool]}' "$@"\n`, { mode: 0o755 }); return file; }; return { ...bins!, ffmpeg: make("ffmpeg"), ffprobe: make("ffprobe") }; };
  it("remembers damage that was reported long before the end", async () => {
    const loud = await before("loud", { ffmpeg: "echo 'error while decoding MB 1 2' >&2; i=0; while [ $i -lt 400 ]; do echo 'something else that is worth a line' >&2; i=$((i+1)); done" }), v = await openVideo(clip);
    await expect((async () => { for await (const _ of streamFrames(v, { width: 80, height: 46, pix: "gray" }, { bins: loud })); })()).rejects.toMatchObject({ message: "the video is damaged: part of it could not be read" });
  });
  it("counts the time of every step against the same deadline", async () => {
    const { existsSync, rmSync } = await import("node:fs"), { execFileSync } = await import("node:child_process"), begun = work.path("begun"), wait = (secs: number) => `[ "$1" = -version ] || sleep ${secs}`, slow = await before("slow", { ffprobe: wait(1), ffmpeg: `touch '${begun}'; ${wait(5)}` });
    // The first start of a new script can take a Mac half a second, so that is not part of the time measured here.
    for (const tool of [slow.ffprobe, slow.ffmpeg]) execFileSync(tool, ["-version"], { stdio: "ignore" }); rmSync(begun);
    // Each step alone is within the time. Together they are not. ffprobe runs twice, which leaves four seconds to spare on a busy machine.
    await expect(measureVideo(clip, { bins: slow, limits: { timeoutMs: 6000 } })).rejects.toMatchObject({ reason: "timeout" }); expect(existsSync(begun)).toBe(true);
  });
  it("matches gray, cb, and cr planes byte-for-byte across multiple frames for BT.709, BT.601, RGB, and full-range sources", async () => {
    const bt601 = work.path("planes-601.mp4"), full = work.path("planes-pc.mp4"), full601 = work.path("planes-601-pc.mp4"), rgb = work.path("planes-rgb.mkv");
    const src = ["-f", "lavfi", "-i", "testsrc2=size=160x90:rate=25:duration=0.4"];
    ffmpeg(...src, "-vf", "scale=out_color_matrix=bt601:out_range=tv,format=yuv420p", "-c:v", "libx264", "-colorspace", "smpte170m", "-color_range", "tv", bt601);
    ffmpeg(...src, "-vf", "scale=out_color_matrix=bt709:out_range=pc,format=yuvj420p", "-c:v", "libx264", "-colorspace", "bt709", "-color_range", "pc", full);
    ffmpeg(...src, "-vf", "scale=out_color_matrix=bt601:out_range=pc,format=yuvj420p", "-c:v", "libx264", "-colorspace", "smpte170m", "-color_range", "pc", full601);
    ffmpeg(...src, "-pix_fmt", "rgb24", "-c:v", "libx264rgb", "-crf", "0", rgb);
    for (const file of [clip, bt601, full, full601, rgb]) {
      const v = await openVideo(file), w = 80, h = sizeFor(v, w).h, n = w * h;
      const take = async (pix: "gray" | "cb" | "cr" | "planes") => {
        const out: Uint8Array[] = [];
        for await (const f of streamFrames(v, { width: w, height: h, pix })) { out.push(f.data); if (out.length === 5) break; }
        return out;
      };
      const [g, cb, cr, packed] = await Promise.all([take("gray"), take("cb"), take("cr"), take("planes")]);
      expect(packed.length, file).toBe(5);
      for (let i = 0; i < packed.length; i++) {
        expect(packed[i]!.length, `${file}#${i}`).toBe(3 * n);
        expect(Buffer.compare(packed[i]!.subarray(0, n), g[i]!), `${file}#${i}:y`).toBe(0);
        expect(Buffer.compare(packed[i]!.subarray(n, 2 * n), cb[i]!), `${file}#${i}:cb`).toBe(0);
        expect(Buffer.compare(packed[i]!.subarray(2 * n, 3 * n), cr[i]!), `${file}#${i}:cr`).toBe(0);
      }
    }
  });
  it("reports timeout when openVideo hits a very short remaining deadline", async () => {
    const slow = await before("short-probe", { ffprobe: "sleep 0.2" });
    await expect(openVideo(clip, { bins: slow, until: Date.now() + 10 })).rejects.toMatchObject({ reason: "timeout" });
  });
});
