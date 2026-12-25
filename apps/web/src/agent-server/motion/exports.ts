/** The files a version is saved as: an HTML page, a React component, or an MP4. */
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { MotionRunError, workspaceMediaPath } from "@stash/data";
import { exportMotionHtml, exportMotionReact, isAnimatedImage, motionAssets, MOTION_EXPORT_LIMITS, originalsLeft, type MotionAssetFiles } from "@stash/maker/motion-studio";
import type { MotionStudioSpec, StoreScope } from "@stash/schema";
import { ndjsonLine } from "@/lib/api-kit";
import { zipFiles } from "@/lib/zip";
import { AsyncQueue } from "../state";
import { fontAssets, fontFiles } from "./fonts";
import { MotionJobError, withMotionJob, type MotionJobReason } from "./jobs";
import { readSpec } from "./specs";
import { openMotionStore } from "./state";

const MIME: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", avif: "image/avif", mp4: "video/mp4", webm: "video/webm" };
const MB = 1024 * 1024, MP4_MS = 10 * 60_000, READ_BYTES = 256 * 1024;
/** `html` is one file with its media inside. `react` is one file while its media is small, and a folder above that. */
export const EXPORT_LIMITS = { html: MOTION_EXPORT_LIMITS.htmlInlineBytes, reactFile: MOTION_EXPORT_LIMITS.reactInlineBytes, reactFolder: 256 * MB } as const;

const refuse = (message: string): never => { throw new MotionRunError("refused", message); };
const missing = (message: string): never => { throw new MotionRunError("missing", message); };

interface MediaFile { key: string; label: string; file: string; mime: string; bytes: number }
interface Source { spec: MotionStudioSpec; fps: number; media: MediaFile[] }
/** The files a spec shows, all of them there and none on a clock of its own. */
export const mediaFiles = (scope: StoreScope, spec: MotionStudioSpec): MediaFile[] => motionAssets(spec).flatMap((a) => {
  if (a.media.root !== "store") return [];
  const file = workspaceMediaPath(scope, a.media.path);
  let bytes: number;
  try { bytes = statSync(file).size; } catch { return refuse(`The file of "${a.label}" is gone. Put in another one, then export again.`); }
  if (a.kind === "image" && isAnimatedImage(readFileSync(file))) refuse(`"${a.label}" is an animated picture, which runs on its own clock and would not follow the piece. Save it as MP4 or WebM and use a video slot.`);
  return [{ key: a.key, label: a.label, file, mime: MIME[a.media.path.split(".").pop()!] ?? "", bytes }];
});
/** A version with the files it shows, all of them there. */
function sourceOf(scope: StoreScope, id: string, revision: number): Source {
  const store = openMotionStore(scope), project = store.project(id) ?? missing("motion project not found"), v = store.version(id, revision) ?? missing(`This project has no revision ${revision}.`), spec = readSpec(v.specJson, revision), theirs = originalsLeft(spec);
  if (theirs.length) refuse(`This version has another brand, but ${theirs.length === 1 ? "one picture is" : `${theirs.length} pictures are`} still the original's, cut from the video. Replace ${theirs.length === 1 ? "it" : "them"}, then export again: ${theirs.map((t) => t.label).join(", ")}.`);
  // The project is called after the original video, so a piece with another brand does not take its title from there.
  return { spec: { ...spec, title: spec.title ?? (spec.rebranded ? spec.brand?.name : project.title.slice(0, 120)) }, fps: project.source.fps, media: mediaFiles(scope, spec) };
}

export interface MotionFile { name: string; type: string; parts: (string | Uint8Array)[] }
export function exportProject(scope: StoreScope, id: string, revision: number, kind: "html" | "react", limits: { html: number; reactFile: number; reactFolder: number } = EXPORT_LIMITS): MotionFile {
  const { spec, media } = sourceOf(scope, id, revision), most = kind === "html" ? limits.html : limits.reactFolder;
  const tooLarge = (): never => { throw new MotionRunError("too_large", `The pictures and videos in this piece take more than ${Math.floor(most / MB)} MB, the most ${kind === "html" ? "one HTML file" : "one export"} can hold. ${kind === "html" ? "Export it as React, or use smaller files." : "Use smaller files, then export again."}`); };
  if (media.reduce((sum, m) => sum + m.bytes, 0) > most) tooLarge();
  const files: MotionAssetFiles = { ...Object.fromEntries(media.map((m) => [m.key, { bytes: readFileSync(m.file), mime: m.mime }])), ...fontAssets(spec) };
  const out = kind === "html" ? exportMotionHtml(spec, files, { inlineBytes: limits.html }) : exportMotionReact(spec, files, { inlineBytes: limits.reactFile }), first = out.files[0]!, name = first.path.split("/").pop()!;
  if (out.layout === "file") return { name, type: kind === "html" ? "text/html; charset=utf-8" : "text/plain; charset=utf-8", parts: [first.content] };
  // A page in a folder of its own cannot be opened by a double click everywhere, so a page is always one file.
  if (kind === "html") return tooLarge();
  return { name: name.replace(/\.tsx$/, ".zip"), type: "application/zip", parts: zipFiles([...out.files, { path: "README.txt", content: `${out.notes.join("\n\n")}\n` }]) };
}

const PLAIN: Partial<Record<MotionJobReason, string>> = {
  timeout: `Making the MP4 took more than ${MP4_MS / 60_000} minutes, so it was stopped. Export HTML or React instead, or make the piece shorter.`,
  unavailable: "An MP4 cannot be made on this machine, because ffmpeg or its browser is not installed.",
  too_large: "This piece is too large for an MP4.",
  failed: "The MP4 could not be made. Try again.",
};
/**
 * Lines of JSON with the progress, then one with the size of the file, then the file itself. An error is a line too.
 * What is wrong with the version is thrown before the first line. Aborting `signal` stops the work.
 */
export async function mp4Stream(scope: StoreScope, id: string, revision: number, signal: AbortSignal): Promise<AsyncGenerator<Uint8Array<ArrayBuffer>, void>> {
  const { spec, fps, media } = sourceOf(scope, id, revision), lines = new AsyncQueue<object>();
  const made: { file?: FileHandle; bytes: number } = { bytes: 0 };
  const work = withMotionJob(signal, (s) => lines.push({ type: "progress", ratio: s.waiting ? null : s.ratio }), (dir) => writeFileSync(join(dir, "spec.json"), JSON.stringify(spec), { mode: 0o600 }), async (dir, run) => {
    const out = join(dir, "motion.mp4");
    await run({ kind: "mp4", spec: join(dir, "spec.json"), media: [...media, ...fontFiles(spec)].map((m) => ({ key: m.key, file: m.file, type: m.mime })), sourceFps: fps, out, timeoutMs: MP4_MS });
    // An open file can still be read after its folder has gone.
    made.file = await open(out, "r"); made.bytes = (await made.file.stat()).size;
  }).catch((e: unknown) => {
    const known = e instanceof MotionJobError ? e.reason : null;
    if (known !== "cancelled" && known !== "busy" && known !== "stopping") console.error("[motion] an MP4 could not be made:", known ?? (e instanceof Error ? e.name : typeof e));
    lines.push({ type: "error", message: (known && PLAIN[known]) ?? (known ? (e as Error).message : PLAIN.failed), code: known ?? "internal" });
  }).finally(() => lines.end());
  const text = (value: object) => new TextEncoder().encode(ndjsonLine(value));
  return (async function* () {
    try {
      for await (const line of lines) yield text(line);
      if (!made.file) return;
      yield text({ type: "file", bytes: made.bytes });
      for (let at = 0; at < made.bytes; ) {
        const { bytesRead, buffer } = await made.file.read(new Uint8Array(READ_BYTES), 0, READ_BYTES, at);
        if (!bytesRead) return;
        at += bytesRead; yield buffer.subarray(0, bytesRead);
      }
    } finally { await work; await made.file?.close(); }
  })();
}
