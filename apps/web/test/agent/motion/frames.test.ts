// @vitest-environment node
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { resolveFfmpeg } from "@stash/maker/clip";
import { frameReader, readFrame } from "@/agent-server/motion/frames";
import { openVideo, streamFrames } from "../../../../../packages/maker/src/motion-studio/measure/decode";
import { removeTemps, temp } from "./kit";

afterEach(removeTemps);
const COLOUR = [253, 46, 0], W = 160, H = 90, unnamed = "setparams=colorspace=unknown:color_primaries=unknown:color_trc=unknown";
/** A clip of one flat colour, encoded with `matrix`, which its file names or not. */
function flat(matrix: "bt709" | "bt601", named: boolean): string {
  const file = join(temp(), "flat.mp4"), rgb = Buffer.concat(Array.from({ length: W * H }, () => Buffer.from(COLOUR)));
  execFileSync(resolveFfmpeg()!.ffmpeg, ["-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${W}x${H}`, "-r", "10", "-i", "pipe:0", "-vf", `scale=out_color_matrix=${matrix}:out_range=tv,format=yuv420p${named ? "" : `,${unnamed}`}`,
    "-c:v", "libx264", "-crf", "4", ...(named ? ["-colorspace", matrix === "bt709" ? "bt709" : "smpte170m"] : []), file], { input: Buffer.concat([rgb, rgb]) });
  return file;
}
it.skipIf(!resolveFfmpeg()).each([["bt709", false], ["bt709", true], ["bt601", true]] as const)("reads the colours of a %s clip as they are (named in the file: %s), as the measuring code does", async (matrix, named) => {
  const file = flat(matrix, named), source = { file, width: W, height: H, durationMs: 200, fps: 10 }, middle = (W * (H / 2) + W / 2) * 3;
  const seen = [...(await readFrame(await frameReader(file), file, source, 0, W, H, AbortSignal.timeout(10_000))).pixels.subarray(middle, middle + 3)];
  const video = await openVideo(file); let measured: number[] = [];
  for await (const f of streamFrames(video, { width: W, height: H, pix: "rgb24" })) { measured = [...f.data.subarray(middle, middle + 3)]; break; }
  expect(video.matrixTagged).toBe(named);
  for (const got of [seen, measured]) got.forEach((v, i) => expect(Math.abs(v - COLOUR[i]!), String(got)).toBeLessThanOrEqual(4));
});
