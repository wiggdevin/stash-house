/**
 * Measuring a video and making an MP4 take all of a machine for seconds or minutes, so each is a process of its own and
 * the web server keeps answering. Heavy jobs (measure, mp4, score) run one at a time; interactive jobs (stills, cut) run
 * up to two at a time in their own queue. Everything a job writes is in its own folder, which goes when the job is over.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { repoRoot } from "@stash/data";
import type { MotionJob, MotionJobEvent } from "@stash/maker/motion-studio/job";
import { agentGlobals } from "../state";
import { endGroups, groupAlive, killNow } from "./processes";
import { JOBS_FOLDER, motionGlobals, motionWorkRoot, type MotionJobLane } from "./state";

export type { MotionJobLane };
export type MotionJobReason = "busy" | "stopping" | "cancelled" | "timeout" | "unavailable" | "too_large" | "too_long" | "no_video" | "failed";
export class MotionJobError extends Error { constructor(readonly reason: MotionJobReason, message: string) { super(message); this.name = "MotionJobError"; } }
/** `waiting`: another job is at work. A ratio of null: it is at work, and how far is not known. */
export type MotionJobState = { waiting: true } | { waiting: false; ratio: number | null };

const LANE_LIMIT: Record<MotionJobLane, number> = { heavy: 1, interactive: 2 };
const WAITING_MAX = 6, GRACE_MS = 4000, REASONS: ReadonlySet<string> = new Set<MotionJobReason>(["timeout", "unavailable", "too_large", "too_long", "no_video"]);
/** Only what the job needs to find its programs. Its own temporary files go into its folder. */
const environment = (dir: string): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(["PATH", "HOME", "LANG", "STASH_FFMPEG_PATH", "STASH_FFPROBE_PATH", "STASH_CHROMIUM_PATH", "PLAYWRIGHT_BROWSERS_PATH", "XDG_CACHE_HOME"].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : []))),
  TMPDIR: dir, NODE_ENV: "production",
});
const cancelled = () => new MotionJobError("cancelled", "Stopped.");

/**
 * Gives `work` a folder and the turn to run jobs in it, and removes the folder afterwards. What `work` returns must not
 * need the folder any more. `prepare` fills the folder at once, so that nothing large stays in memory while it waits.
 * Heavy jobs (measure, mp4, score) run 1 at a time; interactive jobs (stills, cut) run up to 2 at a time in their own queue.
 */
export async function withMotionJob<T>(signal: AbortSignal, on: (s: MotionJobState) => void, prepare: (dir: string) => void, work: (dir: string, run: (job: MotionJob) => Promise<void>) => Promise<T>, lane: MotionJobLane = "heavy"): Promise<T> {
  const g = motionGlobals(), q = g.jobs[lane], limit = LANE_LIMIT[lane];
  if (agentGlobals().shuttingDown) throw new MotionJobError("stopping", "The web server is shutting down.");
  if (q.waiting.size >= WAITING_MAX) throw new MotionJobError("busy", "Too many videos are waiting already. Try again in a few minutes.");
  if (signal.aborted) throw cancelled();
  const quit = new AbortController(), stop = AbortSignal.any([signal, quit.signal]), dir = join(motionWorkRoot(JOBS_FOLDER), `mj_${randomBytes(16).toString("hex")}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  g.jobs.live.add(quit);
  let mine = false;
  try {
    prepare(dir);
    if (q.active >= limit) {
      on({ waiting: true });
      await new Promise<void>((ok, no) => {
        const go = () => { q.waiting.delete(go); stop.removeEventListener("abort", leave); ok(); };
        const leave = () => { q.waiting.delete(go); stop.removeEventListener("abort", leave); no(cancelled()); };
        q.waiting.add(go); stop.addEventListener("abort", leave, { once: true });
        if (stop.aborted) leave();
      });
    } else q.active++;
    mine = true;
    if (stop.aborted) throw cancelled();
    return await work(dir, (job) => runJob(dir, job, stop, on));
  } finally {
    g.jobs.live.delete(quit);
    try { rmSync(dir, { recursive: true, force: true }); } catch { console.warn("[motion] job folder cleanup failed"); }
    // The turn goes straight to the next one, so that a new job cannot step in between.
    if (mine) { const next = q.waiting.values().next().value; if (next) next(); else q.active = Math.max(0, q.active - 1); }
  }
}

/** Returns only when the job's processes are gone. */
async function runJob(dir: string, job: MotionJob, stop: AbortSignal, on: (s: MotionJobState) => void): Promise<void> {
  const g = motionGlobals();
  on({ waiting: false, ratio: null });
  const child: ChildProcess = spawn(process.execPath, [join(/*turbopackIgnore: true*/ repoRoot(), "packages", "agent", "bin", "stash-motion-job.mjs")], { cwd: dir, env: environment(dir), stdio: ["pipe", "pipe", "ignore"], detached: true });
  let last: MotionJobEvent | null = null, over = false, late = false;
  const groups = () => (child.pid && groupAlive(child.pid) ? [child.pid] : []);
  const kill = () => killNow(groups());
  g.jobs.kill.add(kill);
  const closed = new Promise<void>((ok) => { const end = () => { over = true; ok(); }; child.once("close", end); child.once("error", () => { if (!child.pid) end(); }); });
  createInterface({ input: child.stdout! }).on("line", (line) => {
    let e: MotionJobEvent;
    try { e = JSON.parse(line) as MotionJobEvent; } catch { return; }
    if (e.type === "progress") { if (!stop.aborted) on({ waiting: false, ratio: Math.min(1, Math.max(0, e.ratio)) }); } else last = e;
  });
  // stdin stays open: the job ends by itself when it closes, which is also what happens when this server is killed.
  child.stdin!.on("error", () => {}); child.stdin!.write(`${JSON.stringify(job)}\n`);
  // The job keeps its own time; this is for one that no longer answers.
  const timer = setTimeout(() => { late = true; wake(); }, job.timeoutMs + 15_000);
  let wake!: () => void;
  const woken = new Promise<void>((ok) => { wake = ok; });
  stop.addEventListener("abort", wake, { once: true }); if (stop.aborted) wake();
  try {
    await Promise.race([closed, woken]);
    await endGroups(groups, () => over, GRACE_MS, () => console.warn("[motion] a job's process is still alive after KILL"));
  } finally { clearTimeout(timer); stop.removeEventListener("abort", wake); g.jobs.kill.delete(kill); }
  const end = last as MotionJobEvent | null;
  if (stop.aborted) throw cancelled();
  if (late) throw new MotionJobError("timeout", "the job ran out of time");
  if (end?.type === "failed") throw new MotionJobError(REASONS.has(end.reason) ? (end.reason as MotionJobReason) : "failed", end.message);
  if (end?.type !== "done") throw new MotionJobError("failed", "the job ended without an answer");
}
