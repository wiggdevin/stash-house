// @vitest-environment node
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { getStore, saveUpload } from "@stash/data";
import { resolveFfmpeg } from "@stash/maker/clip";
import { resolveChromium } from "@stash/maker/export";
import { motionGlobals } from "@/agent-server/motion/state";
import { GET as exportRoute } from "@/app/api/motion/projects/[id]/versions/[revision]/export/route";
import { readLines } from "@/motion-ui/client";
import { BASE, sleep } from "../server/helpers";
import { informed, picture, project, removeTemps, scope, send, temp, tempStores } from "./kit";

tempStores("motion-mp4"); afterEach(removeTemps);
const jobs = () => join(dirname(process.env.STASH_DB!), "motion-work", "jobs"), left = () => (existsSync(jobs()) ? readdirSync(jobs()) : []);
const ask = (id: string, signal?: AbortSignal) => exportRoute(new Request(`${BASE}/api/motion/projects/${id}/versions/1/export?kind=mp4`, { signal }), { params: Promise.resolve({ id, revision: "1" }) });
type Line = { type: string; ratio?: number | null; bytes?: number };
async function started() {
  const photo = await sharp({ create: { width: 40, height: 40, channels: 3, background: "#ff0000" } }).png().toBuffer(), p = project();
  expect((await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: picture({ root: "store", path: saveUpload(photo, getStore(scope())).path }) })).text).toContain("revision 1");
  return p.id;
}

describe.skipIf(!resolveFfmpeg() || !resolveChromium())("an MP4 of a version", () => {
  it("says how far it is, then sends a video of the same size and length, and leaves nothing", async () => {
    const res = await ask(await started()), lines: Line[] = [], bytes = Buffer.concat(await readLines(res, (l) => { lines.push(l as Line); return (l as Line).type === "file"; }));
    expect([res.status, lines.at(-1)]).toEqual([200, { type: "file", bytes: bytes.length }]);
    const ratios = lines.flatMap((l) => (typeof l.ratio === "number" ? [l.ratio] : [])); expect(ratios.length).toBeGreaterThan(3); expect([...ratios].sort((a, b) => a - b)).toEqual(ratios);
    const file = join(temp(), "out.mp4"), { ffmpeg, ffprobe } = resolveFfmpeg()!; writeFileSync(file, bytes);
    expect(execFileSync(ffprobe, ["-v", "error", "-count_frames", "-show_entries", "stream=width,height,nb_read_frames", "-of", "csv=p=0", file]).toString().trim()).toBe("640,360,10");
    // The picture in the slot is in the film: a red point in the middle of its box.
    const [red, green] = execFileSync(ffmpeg, ["-v", "error", "-i", file, "-frames:v", "1", "-vf", "crop=2:2:450:70", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
    expect(red).toBeGreaterThan(230); expect(green).toBeLessThan(25);
    expect([left(), motionGlobals().jobs.busy, motionGlobals().jobs.kill.size]).toEqual([[], false, 0]);
  }, 90_000);
  it("stops the work when whoever asked goes away", async () => {
    const quit = new AbortController(), res = await ask(await started(), quit.signal), reader = res.body!.getReader();
    await reader.read(); await sleep(500); quit.abort(); await reader.cancel();
    expect([left(), motionGlobals().jobs.busy, motionGlobals().jobs.kill.size]).toEqual([[], false, 0]);
  }, 60_000);
});

it("reads lines and the file after them however the answer is cut into pieces", async () => {
  const file = Buffer.from([10, 0, 123, 10, 255]), whole = Buffer.concat([Buffer.from('{"type":"progress","ratio":0.5}\n{"type":"note","text":"é"}\n{"type":"file","bytes":5}\n'), file]);
  for (const size of [1, 2, 7, 40, whole.length]) {
    const seen: string[] = [], body = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < whole.length; i += size) c.enqueue(new Uint8Array(whole.subarray(i, i + size))); c.close(); } });
    const got = Buffer.concat(await readLines(new Response(body), (l) => { seen.push((l as Line).type); return (l as Line).type === "file"; }));
    expect([seen, [...got]], String(size)).toEqual([["progress", "note", "file"], [...file]]);
  }
});
