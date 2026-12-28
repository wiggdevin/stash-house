/** A new project: the video is measured first, and only a video that could be measured is stored, with its project. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deleteUploads, getStore, MOTION_SOURCE_NAME_MAX, MotionSourceSchema, saveUpload, sniffUpload } from "@stash/data";
import { MeasurementSchema } from "@stash/maker/motion-studio/measurement";
import type { MotionMode, StoreScope } from "@stash/schema";
import { posterOf } from "./frames";
import { MotionJobError, withMotionJob, type MotionJobReason } from "./jobs";
import { hasMotion, measuredBrief, onFrames, sourceFacts, summaryOf } from "./measured";
import { openProject, type MotionProjectView } from "./projects";
import { checkLook, MotionVideoError, videoFromItem, videoFromLink, type MotionVideo } from "./sources";
import { openMotionStore } from "./state";

/** The longest video the store takes. */
export const VIDEO_MAX_MS = 120_000;
const MEASURE_MS = 5 * 60_000, FPS_MAX = 240, TITLE_CHARS = 60;
export type MotionCreateEvent =
  | { type: "progress"; phase: "fetch" | "measure"; ratio: number | null; waiting: boolean }
  | { type: "project"; project: MotionProjectView }
  | { type: "error"; message: string; code: string };

const LONG = `This video is longer than ${VIDEO_MAX_MS / 60_000} minutes. Cut it to the part you want, then try again.`;
const FRAMES = "This video has too many frames to measure. Save it at 60 frames a second or fewer, or cut it shorter, then try again.";
const BROKEN = "This video could not be read. It may be damaged or cut off. Save it again as MP4, then try again.";
const PLAIN: Partial<Record<MotionJobReason, string>> = {
  too_long: LONG, no_video: "No moving picture was found in this file. It may hold only sound, or be damaged. Choose another one.", failed: BROKEN,
  too_large: "The picture in this video is too large to measure. Save it at 4K or smaller, then try again.",
  timeout: "Measuring this video took more than 5 minutes, so it was stopped. Use a shorter or smaller one.",
  unavailable: "Videos cannot be measured on this machine, because ffmpeg is not installed.",
};

const clean = (text: string) => text.replace(/\s+/g, " ").trim();
/** The name the video came with, for people to read. Somebody else may have written it: control and direction characters go, and it is never a path. */
export function sourceName(given: string): string | undefined {
  const name = clean(given.replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, " ")).replace(/\.(?:mp4|m4v|mov|qt|webm)$/i, "").trim();
  return name.slice(0, MOTION_SOURCE_NAME_MAX).replace(/[\ud800-\udbff]$/, "").trim() || undefined;
}
/** The name of the video, or else the request in a few words. */
export function titleOf(request: string, name: string | undefined): string {
  if (name) return name;
  const words = clean(request);
  if (words.length <= TITLE_CHARS) return words || "Motion";
  const cut = words.slice(0, TITLE_CHARS), space = cut.lastIndexOf(" ");
  return `${(space > TITLE_CHARS / 2 ? cut.slice(0, space) : cut).replace(/[\s.,;:]+$/, "")}…`;
}

/** One of: a file, an item of the library, or a link. */
export type MotionVideoFrom = MotionVideo | { item: string } | { url: string };
/** Refused at once, before it waits for its turn. */
export function videoKind(bytes: Uint8Array): "mp4" | "mov" | "webm" {
  const type = sniffUpload(bytes);
  if (type?.kind !== "video") throw new MotionVideoError("not_video", type ? "This is a picture. Choose a video." : "This file is not a video that can be used here, or it is damaged. Use MP4, MOV or WebM.");
  return type.ext as "mp4" | "mov" | "webm";
}
export async function createMotionProject(scope: StoreScope, from: MotionVideoFrom, request: string, signal: AbortSignal, on: (e: MotionCreateEvent) => void, looks: readonly MotionVideo[] = [], mode: MotionMode = "recreate"): Promise<MotionProjectView> {
  const original = mode === "original";
  if (original && !request.trim()) throw new MotionVideoError("no_request", "Say what to make.");
  for (const look of looks) await checkLook(look.bytes);
  const fetched = (ratio: number | null) => on({ type: "progress", phase: "fetch", ratio, waiting: false });
  if (!("bytes" in from)) fetched(null);
  const video = "bytes" in from ? from : "item" in from ? await videoFromItem(scope, from.item, signal, fetched) : await videoFromLink(from.url, signal, fetched);
  const store = openMotionStore(scope), ext = videoKind(video.bytes), name = `video.${ext}`, called = sourceName(video.name);
  try {
    return await withMotionJob(signal, (s) => on({ type: "progress", phase: "measure", ratio: s.waiting ? null : s.ratio, waiting: s.waiting }), (dir) => { writeFileSync(join(dir, name), video.bytes, { mode: 0o600 }); video.bytes = new Uint8Array(); }, async (dir, run) => {
      const file = join(dir, name), out = join(dir, "measurement.json");
      await run({ kind: "measure", file, out, maxDurationMs: VIDEO_MAX_MS, timeoutMs: MEASURE_MS });
      const text = readFileSync(out, "utf8"), parsed = MeasurementSchema.safeParse(JSON.parse(text));
      if (!parsed.success) throw new Error("the measurement is not one this version reads");
      const m = parsed.data;
      if (m.source.frames < 2 || !hasMotion(m)) throw new MotionVideoError("no_motion", original ? "Nothing moves in this video, so there is no motion to learn from. Choose another one." : "Nothing moves in this video, so there is no motion to recreate. Choose another one.");
      const facts = sourceFacts(m);
      if (facts.fps > FPS_MAX) throw new MotionVideoError("too_fast", `This video has more than ${FPS_MAX} frames a second. Save it at ${FPS_MAX} or fewer, then try again.`);
      if (facts.durationMs > VIDEO_MAX_MS) throw new MotionVideoError("too_long", LONG);
      const timed = onFrames(m), brief = measuredBrief(timed, original), files = getStore(scope);
      // A preview is not worth a failed project: without a still the screen shows the video itself.
      const still = await posterOf(file, facts, signal).catch((e: unknown) => { if (signal.aborted) throw e; console.warn("[motion] no still could be read"); return null; });
      signal.throwIfAborted();
      const saved = [saveUpload(readFileSync(file), files).path];
      try {
        const poster = still && saveUpload(still, files).path;
        if (poster) saved.push(poster);
        const pictures = looks.map((l) => { const path = saveUpload(l.bytes, files).path; saved.push(path); return { file: path, name: l.name }; });
        const p = store.createProject({ title: titleOf(request, called), request, mode, source: MotionSourceSchema.parse({ ...facts, file: saved[0], ...(called && { name: called }), ...(poster && { poster }) }), brief, measured: { measurement: text, summary: summaryOf(timed) }, looks: pictures });
        return openProject(scope, p.id);
      } catch (e) { deleteUploads(saved, files); throw e; }
    });
  } catch (e) {
    if (e instanceof MotionJobError) { const plain = e.reason === "too_long" && / frames, over the /.test(e.message) ? FRAMES : PLAIN[e.reason]; if (plain) { console.warn(`[motion] measuring failed: ${e.reason}`); throw new MotionVideoError(e.reason === "failed" ? "unreadable" : e.reason, plain); } }
    throw e;
  }
}
