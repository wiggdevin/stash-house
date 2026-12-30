// @vitest-environment node
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { workspaceMediaPath } from "@stash/data";
import { resolveFfmpeg } from "@stash/maker/clip";
import { MeasurementSchema } from "@stash/maker/motion-studio/measurement";
import { createMotionProject, sourceName, titleOf, type MotionCreateEvent } from "@/agent-server/motion/create";
import { MotionJobError, withMotionJob, type MotionJobState } from "@/agent-server/motion/jobs";
import { BRIEF_PAGE_BYTES, briefPagesNeeded } from "@/agent-server/motion/brief";
import { motionGlobals, sweepMotionLeftovers } from "@/agent-server/motion/state";
import { GET as list, POST as create } from "@/app/api/motion/projects/route";
import { BASE, sleep } from "../server/helpers";
import { motion, removeTemps, run, scope, temp, tempStores } from "./kit";

tempStores("motion-create"); afterEach(removeTemps);
const jobs = () => join(dirname(process.env.STASH_DB!), "motion-work", "jobs"), left = () => (existsSync(jobs()) ? readdirSync(jobs()) : []);
const uploads = () => { const d = dirname(workspaceMediaPath(scope(), `uploads/u_${"0".repeat(32)}.mp4`)); return existsSync(d) ? readdirSync(d) : []; };
/** A small box that slides to the right on a plain ground, or whatever else ffmpeg is asked for. */
const SLIDE = ["-f", "lavfi", "-i", "color=c=0x202020:s=320x180:r=25:d=2", "-f", "lavfi", "-i", "color=c=0xe0e0e0:s=60x40:r=25:d=2", "-filter_complex", "[0][1]overlay=x='40+160*min(1,max(0,(t-0.5)/0.8))':y=70:shortest=1", "-pix_fmt", "yuv420p"];
function make(args: string[]): Uint8Array<ArrayBuffer> { const f = join(temp(), "v.mp4"); execFileSync(resolveFfmpeg()!.ffmpeg, ["-v", "error", "-y", ...args, f]); return new Uint8Array(readFileSync(f)); }
const plain = (seconds: number, rate = 10) => ["-f", "lavfi", "-i", `color=c=blue:s=64x36:r=${rate}:d=${seconds}`, "-pix_fmt", "yuv420p"];
async function send(bytes: Uint8Array<ArrayBuffer>, request = "Keep the slide.", signal?: AbortSignal) {
  const form = new FormData(); form.set("file", new Blob([bytes]), "my_clip.mp4"); form.set("request", request);
  const res = await create(new Request(`${BASE}/api/motion/projects`, { method: "POST", body: form, signal }));
  return { status: res.status, lines: (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as MotionCreateEvent & { error?: string }) };
}

describe.skipIf(!resolveFfmpeg())("a new project from a video", () => {
  it("measures it in a process of its own and keeps the facts, the shots, the whole measurement and the pages to read", async () => {
    const { status, lines } = await send(make(SLIDE)), end = lines.at(-1)!;
    expect(status).toBe(200);
    if (end.type !== "project") throw new Error(JSON.stringify(end));
    expect(end.project).toMatchObject({ title: "my_clip", request: "Keep the slide.", revision: 0, versions: [], run: null, source: { width: 320, height: 180, durationMs: 2000, fps: 25 }, shots: [{ startMs: 0, endMs: 2000, label: "Shot 1" }] });
    const { width, height, fps, ...preview } = end.project.source;
    expect(preview).toEqual({ url: expect.stringMatching(/^\/media\/store\/uploads\/u_\w+\.mp4$/), poster: expect.stringMatching(/^\/media\/store\/uploads\/u_\w+\.jpg$/), name: "my_clip", durationMs: 2000 });
    expect((await (await list(new Request(`${BASE}/api/motion/projects`))).json() as { projects: unknown[] }).projects).toEqual([{ id: end.project.id, title: "my_clip", revision: 0, request: "Keep the slide.", mode: "recreate", source: preview }]);
    const still = sharp(workspaceMediaPath(scope(), motion().project(end.project.id)!.source.poster!)); expect(await still.metadata()).toMatchObject({ format: "jpeg", width, height });
    const [red] = (await still.stats()).channels; expect(red!.max - red!.min).toBeGreaterThan(150); expect(fps).toBe(25);
    const ratios = lines.flatMap((l) => (l.type === "progress" ? [l] : []));
    expect(ratios[0]).toEqual({ type: "progress", phase: "measure", ratio: null, waiting: false }); expect(ratios.at(-1)?.ratio).toBe(1);
    const m = MeasurementSchema.parse(JSON.parse(motion().measurement(end.project.id)!)), p = motion().project(end.project.id)!;
    expect(m.shots[0]!.parts.some((x) => x.moves.length)).toBe(true);
    expect(motion().measured(p.id)).toEqual({ shots: end.project.shots, unmeasured: end.project.unmeasured });
    expect(p.brief[0]).toMatch(m.shots.some((s) => s.unmeasured.length) ? /^WHAT THE MEASURING COULD NOT READ/ : /reports nothing that it could not read/);
    expect(p.brief.slice(1).map((t) => /^.*? (overview|parts|boxes), 1 to/.exec(t.split("\n")[0]!)?.[1])).toEqual(expect.arrayContaining(["overview", "parts"]));
    expect(p.brief.every((t) => Buffer.byteLength(t) < BRIEF_PAGE_BYTES)).toBe(true);
    expect(briefPagesNeeded(p, run(p.id, { model: "gemini-4-neon-high" }).run, null).length).toBeGreaterThan(p.brief.length);
    expect(briefPagesNeeded(p, run(p.id).run, null).length).toBeGreaterThanOrEqual(2);
    expect([left(), uploads().length, motionGlobals().jobs.busy, motionGlobals().jobs.kill.size]).toEqual([[], 2, false, 0]);
  }, 60_000);

  it.each([
    ["no motion", () => make(plain(1)), "no_motion", /Nothing moves/],
    ["a single frame", () => make([...plain(1), "-frames:v", "1"]), "no_motion", /Nothing moves/],
    ["more than two minutes", () => make(plain(122, 2)), "too_long", /longer than 2 minutes/],
    ["too many frames", () => make(plain(46, 240)), "too_long", /too many frames.*60 frames a second/],
    ["a damaged file", () => { const b = make(SLIDE), at = Buffer.from(b).indexOf("moov"); b.fill(0xff, at + 8, at + 200); return b; }, "no_video", /only sound, or be damaged/],
    ["sound only", () => make(["-f", "lavfi", "-i", "sine=d=1"]), "no_video", /only sound, or be damaged/],
  ])("says plainly what is wrong with %s, and keeps nothing", async (_, video, code, message) => {
    const { status, lines } = await send(video());
    expect([status, lines.at(-1)]).toEqual([200, { type: "error", code, message: expect.stringMatching(message) }]);
    expect([left(), uploads(), motion().projects()]).toEqual([[], [], []]);
  }, 60_000);

  it("lets one work at a time, says that the next one waits, and leaves nothing of one that is stopped", async () => {
    const video = make(SLIDE), quit = new AbortController(), seen: Record<"a" | "b", MotionCreateEvent[]> = { a: [], b: [] };
    const start = (k: "a" | "b", signal: AbortSignal) => createMotionProject(scope(), { bytes: video.slice(), name: "x.mp4" }, "", signal, (e) => seen[k].push(e));
    const a = start("a", quit.signal).catch((e: unknown) => e), b = start("b", new AbortController().signal);
    await sleep(300);
    expect([seen.b, left().length]).toEqual([[{ type: "progress", phase: "measure", ratio: null, waiting: true }], 2]);
    quit.abort();
    expect(await a).toMatchObject({ reason: "cancelled" });
    expect((await b).title).toBe("x");
    expect(seen.b[1]).toMatchObject({ waiting: false, ratio: null });
    expect([left(), uploads().length, motion().projects().length, motionGlobals().jobs.busy]).toEqual([[], 2, 1, false]);
  }, 60_000);

  it("ends a job at its time limit", async () => {
    const states: MotionJobState[] = [], video = make(SLIDE);
    const e = await withMotionJob(new AbortController().signal, (s) => states.push(s), (dir) => writeFileSync(join(dir, "v.mp4"), video), (dir, go) => go({ kind: "measure", file: join(dir, "v.mp4"), out: join(dir, "m.json"), maxDurationMs: 120_000, timeoutMs: 1 })).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(MotionJobError); expect(e).toMatchObject({ reason: "timeout" }); expect(left()).toEqual([]);
  }, 60_000);

  it("stops when whoever asked goes away", async () => {
    const quit = new AbortController(), answer = send(make(SLIDE), "", quit.signal).catch(() => null);
    await sleep(400); quit.abort(); await answer;
    for (let i = 0; motionGlobals().jobs.busy && i < 200; i++) await sleep(50);
    expect([left(), uploads(), motion().projects()]).toEqual([[], [], []]);
  }, 60_000);
});

describe("a drop", () => {
  it("makes nothing when it was cancelled before the measuring began", async () => {
    const quit = new AbortController(), form = new FormData(); form.set("file", new Blob([Buffer.from([0, 0, 0, 24, ...Buffer.from("ftypisom"), 0, 0, 2, 0, ...Buffer.from("isommp42"), 0, 0, 0, 8, ...Buffer.from("moov")])]), "x.mp4");
    const req = new Request(`${BASE}/api/motion/projects`, { method: "POST", body: form }); Object.defineProperty(req, "signal", { value: quit.signal }); quit.abort();
    const res = await create(req); expect([res.status, await res.json()]).toMatchObject([499, { code: "cancelled" }]); expect([left(), motion().projects()]).toEqual([[], []]);
  });
  it("says that the video and the pictures count together", async () => {
    const res = await create(new Request(`${BASE}/api/motion/projects`, { method: "POST", headers: { "content-length": String(2 ** 40) }, body: "x" }));
    expect([res.status, await res.json()]).toEqual([413, { code: "too_large", error: "This upload is over 200 MB. The video and the pictures for the look count together." }]);
  });
});

describe("a file that is no video", () => {
  it("is refused at once", async () => {
    const png = new Uint8Array(await sharp({ create: { width: 4, height: 4, channels: 3, background: "#ffffff" } }).png().toBuffer());
    for (const [bytes, text] of [[png, /picture/], [new Uint8Array([1, 2, 3]), /not a video/]] as const) { const r = await send(bytes); expect(r.status).toBe(415); expect(r.lines[0]!.error).toMatch(text); }
  });
  it("is called what the video was called, as plain text of a sensible length", () => {
    expect([" my_first-clip.MOV ", "Launch v1.5", "a\u0000b\u202e\n c.mp4", "../../etc/x.webm", ".mp4", "\u0007 "].map(sourceName)).toEqual(["my_first-clip", "Launch v1.5", "a b c", "../../etc/x", undefined, undefined]);
    expect(sourceName("x".repeat(500))).toHaveLength(120); expect(sourceName(`${"x".repeat(119)}\u{1f600}`)).toBe("x".repeat(119));
  });
  it("gets its title from the name, or from the request", () => {
    expect([titleOf("Keep it", "My clip"), titleOf("  Keep\nthe reveal ", undefined), titleOf("", undefined)]).toEqual(["My clip", "Keep the reveal", "Motion"]);
    expect(titleOf("Recreate the recording pill and keep every one of its size changes, please", undefined)).toBe("Recreate the recording pill and keep every one of its size…");
  });
});

describe("what a stopped server left", () => {
  it("removes job folders at the start", () => {
    const root = join(temp(), "motion-work"), dir = join(root, "jobs", `mj_${"a".repeat(32)}`);
    execFileSync("mkdir", ["-p", dir, join(root, "jobs", "other")]); writeFileSync(join(dir, "video.mp4"), "x");
    sweepMotionLeftovers(root);
    expect(readdirSync(join(root, "jobs"))).toEqual(["other"]);
  });
});
