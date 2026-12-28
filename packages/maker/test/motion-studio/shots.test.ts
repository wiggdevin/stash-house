import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openVideo } from "../../src/motion-studio/measure/decode";
import { scanShots } from "../../src/motion-studio/measure/shots";
import { bins, ffmpeg, workDir } from "./fixture";

describe.skipIf(!bins)("motion studio shots (real ffmpeg)", { timeout: 120_000 }, () => {
  const work = workDir(), code = ["-c:v", "libx264", "-pix_fmt", "yuv420p"];
  // Two unlike pictures with detail of their own: colour bars and a colour chart, each still.
  const pics = ["-f", "lavfi", "-i", "smptehdbars=s=320x180:r=24:d=2,setsar=1", "-f", "lavfi", "-i", "colorchart=patch_size=54x45,scale=320:180,setsar=1,loop=-1:1,setpts=N/24/TB,fps=24,trim=duration=2"];
  beforeAll(() => { for (const [name, kind] of [["dissolve", "fade"], ["wipe", "wipeleft"], ["push", "slideup"]] as const) ffmpeg(...pics, "-filter_complex", `[0][1]xfade=transition=${kind}:duration=0.5:offset=1`, ...code, work.path(`${name}.mp4`)); for (const [name, a, b] of [["fade", ",fade=t=out:st=1:d=0.25", ",fade=t=in:st=0:d=0.25"], ["cut", "", ""]] as const) ffmpeg(...pics, "-filter_complex", `[0]trim=duration=${name === "fade" ? 1.25 : 1}${a}[a];[1]trim=duration=1${b}[b];[a][b]concat=n=2`, ...code, work.path(`${name}.mp4`)); }, 60_000);
  afterAll(work.clean);
  it.each([["cut", undefined], ["dissolve", undefined], ["wipe", "left"], ["push", "up"], ["fade", undefined]] as const)("names a %s with its start and end", async (kind, direction) => {
    const s = await scanShots(await openVideo(work.path(`${kind}.mp4`))); expect(s.transitions).toHaveLength(1);
    const t = s.transitions[0]!; expect([t.kind, t.direction]).toEqual([kind, direction]); expect(t.confidence).toBeGreaterThan(0.4); expect(s.shots).toHaveLength(2);
    if (kind === "cut") expect([t.from, t.to]).toEqual([24, 24]); else { expect(Math.abs(t.from - 25)).toBeLessThanOrEqual(3); expect(Math.abs(t.to - 36)).toBeLessThanOrEqual(3); }
  });
});
