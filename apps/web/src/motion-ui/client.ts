import { appPath, MOTION_RUN_HEADER, type MediaRef, type MotionStudioEdit, type MotionStudioSpec } from "@stash/schema";

import type { MotionRunEvent } from "@/agent-server/motion/follow";
import type { MotionLiveRun, MotionLookView, MotionProjectSummary, MotionProjectView, MotionVersionView } from "@/agent-server/motion/projects";
import type { MotionScore } from "@/agent-server/motion/score";
import type { MotionMode, MotionRole } from "@stash/schema";

export type RunEvent = MotionRunEvent;
export type RunInput = MotionLiveRun["input"];
export type Project = MotionProjectView;
export type ProjectSummary = MotionProjectSummary;
export type Version = MotionVersionView;
export type Look = MotionLookView;
export type Score = MotionScore;
export type Role = MotionRole;
export interface Model {
  id: string;
  label: string;
  provider: string;
  roles: Role[];
  available: boolean;
  reason: string | null;
}
/** One video: a file, an item of the library or a board, or a link to a video file. */
export type VideoSource = { file: File } | { item: string } | { url: string };
export type CreationProgress = { phase: "upload" | "fetch" | "measure"; ratio: number | null; waiting?: boolean }; // waiting: another video is being measured first.
export type ExportKind = "html" | "react" | "mp4";
export interface MotionStudioClient {
  list(): Promise<ProjectSummary[]>;
  create(input: { source: VideoSource; request: string; /** Recreate the video, unless it says original. */ mode?: MotionMode; looks?: File[] }, on: (p: CreationProgress) => void, signal: AbortSignal): Promise<Project>;
  open(id: string): Promise<Project>;
  version(id: string, revision: number): Promise<{ spec: MotionStudioSpec; urls: Record<string, string>; urlsExpireAt?: number }>;
  /** `started` gets the id of the run, before its first event. */
  run(id: string, input: RunInput, on: (event: RunEvent) => void, signal: AbortSignal, started?: (run: string) => void): Promise<void>;
  follow(id: string, run: string, on: (event: RunEvent) => void, signal: AbortSignal): Promise<void>;
  /** Another run than the named one is left alone, and the answer is "ended". */
  stop(id: string, run: string): Promise<"stopped" | "stopping" | "ended">;
  edit(id: string, input: { baseRevision: number; edit: MotionStudioEdit }): Promise<Version>;
  undo(id: string, baseRevision: number): Promise<Version>;
  restore(id: string, revision: number, baseRevision: number): Promise<Version>;
  uploadMedia(id: string, file: File): Promise<{ media: MediaRef; url: string }>;
  addLook(id: string, file: File): Promise<Look[]>;
  removeLook(id: string, look: string): Promise<Look[]>;
  models(): Promise<Model[]>;
  exportFile(id: string, revision: number, kind: ExportKind, on: (ratio: number | null) => void, signal: AbortSignal): Promise<Blob>;
}

/** What the server refused, in its own words, with its short code. */
export class MotionError extends Error {
  constructor(message: string, readonly code?: string) { super(message); this.name = "MotionError"; }
}
function refusal(status: number, text: string) {
  let body: { error?: unknown; code?: unknown } = {};
  try { body = JSON.parse(text) as typeof body; } catch { /* Not an answer of the app itself. */ }
  const message = typeof body?.error === "string" ? body.error : `The server answered with an error (${status}).`;
  return new MotionError(message, typeof body?.code === "string" ? body.code : undefined);
}
async function send(path: string, init?: RequestInit) {
  const res = await fetch(appPath(`/api/motion${path}`), { cache: "no-store", ...init });
  if (!res.ok) throw refusal(res.status, await res.text());
  return res;
}
const get = async <T,>(path: string) => await (await send(path)).json() as T;
const body = (value: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
const post = async <T,>(path: string, value: unknown) => await (await send(path, body(value))).json() as T;
const at = (id: string) => `/projects/${encodeURIComponent(id)}`;

/** Reads JSON lines as they arrive. Once `on` returns true, what follows is the bytes of a file, which are returned. */
export async function readLines(res: Response, on: (line: unknown) => boolean | void): Promise<Uint8Array<ArrayBuffer>[]> {
  const reader = res.body!.getReader(), file: Uint8Array<ArrayBuffer>[] = [];
  let rest = new Uint8Array(0), raw = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (raw) { file.push(new Uint8Array(value)); continue; }
    const joined = new Uint8Array(rest.length + value.length);
    joined.set(rest); joined.set(value, rest.length);
    let from = 0;
    for (let end; !raw && (end = joined.indexOf(10, from)) >= 0; from = end + 1) {
      const line = new TextDecoder().decode(joined.subarray(from, end)).trim();
      if (line) raw = on(JSON.parse(line)) === true;
    }
    rest = joined.slice(from);
    if (raw) { file.push(rest); rest = new Uint8Array(0); }
  }
  return file;
}

async function events(res: Response, on: (event: RunEvent) => void) {
  let over = false;
  await readLines(res, line => {
    const event = line as RunEvent;
    over ||= event.type === "done" || event.type === "error";
    on(event);
  });
  if (!over) throw new MotionError("The connection ended before the run did.", "cut");
}

type Creation =
  | { type: "progress"; phase: "fetch" | "measure"; ratio: number | null; waiting: boolean }
  | { type: "project"; project: Project }
  | { type: "error"; message: string; code: string };
/** A request of the older kind: only that one says how much of an upload has been sent. */
function create({ source, request, mode, looks = [] }: { source: VideoSource; request: string; mode?: MotionMode; looks?: File[] }, on: (p: CreationProgress) => void, signal: AbortSignal) {
  return new Promise<Project>((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest(), form = new FormData();
    for (const [name, value] of Object.entries(source)) form.set(name, value as string | File);
    form.set("request", request);
    if (mode) form.set("mode", mode);
    for (const look of looks) form.append("look", look);
    let read = 0, end: Creation | undefined;
    const stop = () => xhr.abort();
    const lines = () => {
      if (xhr.status !== 200) return;
      for (let next; (next = xhr.responseText.indexOf("\n", read)) >= 0; read = next + 1) {
        const line = xhr.responseText.slice(read, next).trim();
        if (!line) continue;
        const e = JSON.parse(line) as Creation;
        if (e.type === "progress") on({ phase: e.phase, ratio: e.ratio, waiting: e.waiting }); else end = e;
      }
    };
    xhr.upload.onprogress = e => "file" in source && on({ phase: "upload", ratio: e.lengthComputable ? e.loaded / e.total : null });
    xhr.upload.onload = () => on({ phase: "file" in source ? "measure" : "fetch", ratio: null });
    xhr.onprogress = lines;
    xhr.onload = () => {
      lines();
      if (xhr.status !== 200) reject(refusal(xhr.status, xhr.responseText));
      else if (end?.type === "project") resolve(end.project);
      else reject(end?.type === "error" ? new MotionError(end.message, end.code) : new MotionError("The connection ended before the video was measured.", "cut"));
    };
    xhr.onerror = () => reject(new Error("Network error"));
    xhr.onabort = () => reject(new DOMException("Stopped", "AbortError"));
    xhr.onloadend = () => signal.removeEventListener("abort", stop);
    signal.addEventListener("abort", stop, { once: true });
    xhr.open("POST", appPath("/api/motion/projects"));
    xhr.send(form);
  });
}

async function exportFile(id: string, revision: number, kind: ExportKind, on: (ratio: number | null) => void, signal: AbortSignal) {
  const res = await send(`${at(id)}/versions/${revision}/export?kind=${kind}`, { signal });
  if (kind !== "mp4") return res.blob();
  let size: number | undefined, failed: MotionError | undefined;
  const bytes = await readLines(res, line => {
    const e = line as { type: "progress"; ratio: number | null } | { type: "file"; bytes: number } | { type: "error"; message: string; code: string };
    if (e.type === "progress") on(e.ratio);
    else if (e.type === "error") failed = new MotionError(e.message, e.code);
    else { size = e.bytes; return true; }
  });
  if (failed) throw failed;
  const file = new Blob(bytes, { type: "video/mp4" });
  if (file.size !== size) throw new MotionError("The connection ended before the file was complete.", "cut");
  return file;
}

export const motionClient: MotionStudioClient = {
  list: async () => (await get<{ projects: ProjectSummary[] }>("/projects")).projects,
  create,
  open: id => get(at(id)),
  version: (id, revision) => get(`${at(id)}/versions/${revision}`),
  run: async (id, input, on, signal, started) => {
    const res = await send(`${at(id)}/run`, { ...body(input), signal }), run = res.headers.get(MOTION_RUN_HEADER);
    if (run) started?.(run);
    await events(res, on);
  },
  follow: async (id, run, on, signal) => events(await send(`${at(id)}/run?run=${encodeURIComponent(run)}`, { signal }), on),
  stop: async (id, run) => {
    const response = await send(`${at(id)}/run?run=${encodeURIComponent(run)}`, { method: "DELETE" });
    if (response.status === 202) return "stopping";
    return (await response.json()).stopped ? "stopped" : "ended";
  },
  edit: (id, input) => post(`${at(id)}/edit`, input),
  undo: (id, baseRevision) => post(`${at(id)}/undo`, { baseRevision }),
  restore: (id, revision, baseRevision) => post(`${at(id)}/restore`, { revision, baseRevision }),
  uploadMedia: async (id, file) => {
    const form = new FormData();
    form.set("file", file);
    return await (await send(`${at(id)}/media`, { method: "POST", body: form })).json() as { media: MediaRef; url: string };
  },
  addLook: async (id, file) => {
    const form = new FormData();
    form.set("file", file);
    return (await (await send(`${at(id)}/looks`, { method: "POST", body: form })).json() as { looks: Look[] }).looks;
  },
  removeLook: async (id, look) => (await (await send(`${at(id)}/looks`, { ...body({ look }), method: "DELETE" })).json() as { looks: Look[] }).looks,
  models: async () => (await get<{ models: Model[] }>("/models")).models,
  exportFile,
};

export const isStale = (error: unknown) => typeof error === "object" && error !== null && "code" in error && error.code === "stale";

export function problem(error: unknown) {
  const message = error instanceof Error ? error.message.trim() : "";
  if (/fetch failed|failed to fetch|network ?error|network request failed|load failed|econnreset|econnrefused|etimedout/i.test(message))
    return "Couldn’t reach the server. Check your connection and try again.";
  if (!message) return "The request failed.";
  return /[.!?]$/.test(message) ? message : message + ".";
}
export function scoreVerdict(score: Score, measuring = false) {
  if (!score) return measuring ? "Measuring the match…" : "Match not checked yet";
  return score.verdict === "pass" ? "Matches" : score.verdict === "miss" ? "Doesn’t match yet" : "Not fully measured";
}
export function scoreCounts(score: NonNullable<Score>) {
  const moves = score.total ? `${score.matched} of ${score.total} ${score.total === 1 ? "move" : "moves"} matched` : score.verdict === "miss" ? "No moves to compare" : "Nothing to measure";
  return moves + (score.unmeasured && score.total ? ` · ${score.unmeasured} unmeasured` : "");
}
export function scoreText(score: Score, measuring = false) {
  return scoreVerdict(score, measuring) + (score ? ` · ${scoreCounts(score)}` : "");
}
export const percent = (ratio: number | null) => ratio === null ? "" : ` · ${Math.round(ratio * 100)}%`;
