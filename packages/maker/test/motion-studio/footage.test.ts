import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cutFootage } from "../../src/motion-studio/footage";
import { openVideo, streamFrames } from "../../src/motion-studio/measure/decode";
import { bins, ffmpeg, workDir } from "./fixture";

describe.skipIf(!bins)("footage cut out of a video", { timeout: 60_000 }, () => {
  const work = workDir(), clip = work.path("held.mp4"), box = { left: 0, top: 0, width: 64, height: 64 }, input = { file: clip, width: 64, height: 64, fps: 25, report: work.path("cuts.json") };
  let shown: number[];
  // Every frame lighter than the one before it. The picture of 400 ms, number 10, is held until 800 ms, where number 11 comes.
  beforeAll(async () => { ffmpeg("-f", "lavfi", "-i", "color=c=black:s=64x64:r=25:d=1.6,geq=lum='N*6':cb=128:cr=128,select='not(between(n,11,19))',setparams=colorspace=bt709:range=tv", "-fps_mode", "vfr", "-c:v", "libx264", "-crf", "4", "-pix_fmt", "yuv420p", clip); shown = await levels(clip); });
  afterAll(work.clean);
  const levels = async (file: string) => { const out: number[] = []; for await (const f of streamFrames(await openVideo(file), { width: 64, height: 64, pix: "gray" })) out.push(f.data[32 * 64 + 32]!); return out; };
  /** Which picture of the video each frame shows. */
  const pictures = async (file: string) => (await levels(file)).map((v) => shown.reduce((a, s, i) => (Math.abs(s - v) < Math.abs(shown[a]! - v) ? i : a), 0));

  it("writes over no file that is already there, and leaves none of its own", async () => {
    const other = work.path("taken.mp4.part"), report = work.path("taken.json"); writeFileSync(other, "mine"); writeFileSync(`${report}.part`, "mine too");
    expect(await cutFootage({ ...input, report, cuts: [{ out: work.path("taken.mp4"), frame: 0, frames: 4, ...box }] }, { timeoutMs: 30_000 })).toMatchObject([{ frames: 4 }]); expect([other, `${report}.part`].map((f) => existsSync(f) && readFileSync(f, "utf8"))).toEqual(["mine", "mine too"]);
    expect(readdirSync(dirname(other)).filter((f) => f.endsWith(".part")).sort()).toEqual(["taken.json.part", "taken.mp4.part"]);
  });
  it("starts with the picture that is held at that time, not with the next one", async () => {
    expect(await cutFootage({ ...input, cuts: [{ out: work.path("a.mp4"), frame: 15, frames: 8, ...box }] }, { timeoutMs: 30_000 })).toMatchObject([{ frames: 8 }]);
    expect(await pictures(work.path("a.mp4"))).toEqual([10, 10, 10, 10, 10, 11, 12, 13]);
  });
  it("is as long as was asked, and is no footage when the video ends well before that", async () => {
    const [two, more] = await cutFootage({ ...input, cuts: [{ out: work.path("b.mp4"), frame: 38, frames: 4, ...box }, { out: work.path("c.mp4"), frame: 38, frames: 9, ...box }] }, { timeoutMs: 30_000 });
    expect(two).toMatchObject({ frames: 4 }); expect(await pictures(work.path("b.mp4"))).toEqual([29, 30, 30, 30]); expect(more).toEqual({ why: "the footage did not come out as asked" });
  });
  it("never leaves half a report", async () => {
    const seen: number[] = [], { ino } = await import("node:fs").then((fs) => ({ ino: () => fs.statSync(input.report).ino }));
    await cutFootage({ ...input, cuts: [0, 5].map((frame) => ({ out: work.path(`d${frame}.mp4`), frame, frames: 3, ...box })) }, { timeoutMs: 30_000, onProgress: () => { seen.push(ino()); } });
    // Another file each time: the one before is whole until the new one takes its place.
    expect(new Set(seen).size).toBe(2); expect(JSON.parse(readFileSync(input.report, "utf8"))).toHaveLength(2);
  });
});
