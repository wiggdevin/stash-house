/**
 * Heavy motion work in a process of its own: measuring a clip, cutting footage out of it, drawing single frames of a piece, making an MP4, or scoring a piece against its video. The web server starts one through
 * `packages/agent/bin/stash-motion-job.mjs`, sends the job as one line on stdin and reads one JSON line per event from
 * stdout. It ends by itself when stdin closes, so it never outlives the server that asked.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { MotionStudioSpecSchema } from "@stash/schema";
import { cutFootage, type FootageInput } from "./footage";
import { exportMp4, mp4Fps, withMotionPage } from "./frames";
import type { MotionAssetFile } from "./export";
import { measureVideo, MeasurementSchema } from "./measure";
import { motionPage } from "./page";
import { scoreSpec } from "./score";

/** Where the page asks for its media while it is captured. Nothing answers there but the capture itself. */
const ORIGIN = "http://motion.invalid";
interface Piece { /** A file with the spec as JSON. */ spec: string; media: { key: string; file: string; type: string }[] }
export type MotionJob =
  | { kind: "measure"; file: string; /** The Measurement goes here, as JSON. */ out: string; maxDurationMs: number; timeoutMs: number }
  | ({ kind: "cut"; timeoutMs: number } & FootageInput)
  | ({ kind: "stills"; timesMs: number[]; /** The id of one interaction to show at these times, with the rest of the piece at rest. */ interaction?: string; /** The folder that gets one PNG for each time, at full size, named by its place in the list from 0. */ out: string; timeoutMs: number } & Piece)
  | ({ kind: "mp4"; /** The rate of the video it came from. */ sourceFps: number; out: string; timeoutMs: number } & Piece)
  | ({ kind: "score"; /** The video, and a file with the Measurement `measure` made of that same video. */ reference: string; measurement: string; /** The ScoreSummary goes here, as JSON. */ out: string; timeoutMs: number } & Piece);
export type { ScoreSummary, UnreadCheck } from "./score";
export type { FootageCut, FootageResult } from "./footage";
/** `progress` is a share from 0 to 1, and is only sent when it is really known. */
export type MotionJobEvent = { type: "progress"; ratio: number } | { type: "done" } | { type: "failed"; reason: string; message: string };


export async function runMotionJob(job: MotionJob, signal: AbortSignal, on: (ratio: number) => void): Promise<void> {
  if (job.kind === "measure") {
    const m = await measureVideo(job.file, { signal, limits: { maxDurationMs: job.maxDurationMs, timeoutMs: job.timeoutMs }, onProgress: (done, of) => { if (of > 0) on(Math.min(1, done / of)); } });
    await writeFile(job.out, JSON.stringify(m), { mode: 0o600 });
    return;
  }
  if (job.kind === "cut") { await cutFootage(job, { signal, timeoutMs: job.timeoutMs, onProgress: on }); return; }
  const spec = MotionStudioSpecSchema.parse(JSON.parse(await readFile(job.spec, "utf8")));
  // Slots that show the same file share it.
  const read = new Map<string, Promise<Uint8Array>>(), media = (file: string) => { const known = read.get(file) ?? readFile(file); read.set(file, known); return known; };
  if (job.kind === "score") {
    const assets: Record<string, MotionAssetFile> = {};
    for (const m of job.media) assets[m.key] = { bytes: await media(m.file), mime: m.type };
    const { summary } = await scoreSpec({ reference: job.reference, measurement: MeasurementSchema.parse(JSON.parse(await readFile(job.measurement, "utf8"))), spec, files: assets }, { signal, limits: { timeoutMs: job.timeoutMs } });
    await writeFile(job.out, JSON.stringify(summary), { mode: 0o600 });
    return;
  }
  const urls: Record<string, string> = {}, files: Record<string, { bytes: Uint8Array; type: string }> = {};
  for (const [i, m] of job.media.entries()) { const path = `media/${i}`; urls[m.key] = `${ORIGIN}/${path}`; files[path] = { bytes: await media(m.file), type: m.type }; }
  const page = { html: motionPage(spec, urls, { mediaOrigins: [ORIGIN] }), files };
  if (job.kind === "stills") {
    const of = job.interaction === undefined ? undefined : spec.interactions.findIndex((i) => i.id === job.interaction);
    if (of === -1) throw new Error("the piece has no such interaction");
    await withMotionPage(page, spec, { signal, timeoutMs: job.timeoutMs }, async (m) => { for (const [i, ms] of job.timesMs.entries()) { await m.seek(ms, of); await writeFile(join(job.out, `${i}.png`), await m.shot(), { mode: 0o600 }); on((i + 1) / job.timesMs.length); } });
    return;
  }
  await exportMp4(page, { width: spec.width, height: spec.height, fps: mp4Fps(job.sourceFps, spec.durationMs), durationMs: spec.durationMs, out: job.out }, { signal, timeoutMs: job.timeoutMs, onProgress: on });
}

export async function main(): Promise<void> {
  const quit = new AbortController(), say = (e: MotionJobEvent) => process.stdout.write(`${JSON.stringify(e)}\n`);
  for (const s of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(s, () => quit.abort());
  process.stdout.on("error", () => quit.abort());
  const lines = createInterface({ input: process.stdin });
  const first = new Promise<string | null>((ok) => { lines.once("line", ok); lines.once("close", () => { ok(null); quit.abort(); }); });
  const line = await first;
  let last: MotionJobEvent = { type: "done" }, shown = -1;
  try {
    if (line === null) throw Object.assign(new Error("no job was sent"), { reason: "failed" });
    await runMotionJob(JSON.parse(line) as MotionJob, quit.signal, (ratio) => { const whole = Math.floor(ratio * 100); if (whole > shown) { shown = whole; say({ type: "progress", ratio }); } });
  } catch (e) {
    const reason = (e as { reason?: unknown }).reason;
    last = { type: "failed", reason: quit.signal.aborted ? "cancelled" : typeof reason === "string" ? reason : "failed", message: (e instanceof Error ? e.message : "the job failed").slice(0, 1000) };
  }
  process.stdout.write(`${JSON.stringify(last)}\n`, () => process.exit(last.type === "done" ? 0 : 1));
}
