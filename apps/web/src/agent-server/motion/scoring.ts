/** Measures a version a maker stored against its video, in a job process (jobs.ts). Nothing waits for it that must not fail with it: whatever goes wrong, the version stays stored and its score stays null. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { motionScorable, workspaceMediaPath, type MotionVersion } from "@stash/data";
import type { StoreScope } from "@stash/schema";
import { mediaFiles } from "./exports";
import { fontFiles } from "./fonts";
import { MotionJobError, withMotionJob } from "./jobs";
import { readScore, type StoredScore } from "./score";
import { readSpec } from "./specs";
import { openMotionStore } from "./state";

/** For the wait behind other jobs and the work itself. A clip of 8 seconds takes about 10. */
export const SCORE_MS = 4 * 60_000;
/** True when a version is one to measure, and its project has a measurement to hold it against. */
export const canScore = (scope: StoreScope, v: MotionVersion): boolean => motionScorable(v) && openMotionStore(scope).mode(v.projectId) !== "original" && openMotionStore(scope).measured(v.projectId) !== null;

/** Scores and keeps it. Null when there is no score, for whatever reason. It never throws. */
export async function scoreVersion(scope: StoreScope, v: MotionVersion, signal: AbortSignal, maxMs: number): Promise<StoredScore | null> {
  const timeoutMs = Math.floor(Math.min(SCORE_MS, maxMs)), late = AbortSignal.timeout(Math.max(0, timeoutMs));
  try {
    if (timeoutMs < 1000) throw new MotionJobError("timeout", "no time is left");
    const store = openMotionStore(scope), project = store.project(v.projectId)!, measurement = store.measurement(v.projectId)!, spec = readSpec(v.specJson, v.revision);
    // The same files as the stills and the MP4, fonts too: other lettering has other sizes.
    const media = [...mediaFiles(scope, spec), ...fontFiles(spec)].map((m) => ({ key: m.key, file: m.file, type: m.mime }));
    const said = await withMotionJob(AbortSignal.any([signal, late]), () => {}, (dir) => { writeFileSync(join(dir, "spec.json"), v.specJson, { mode: 0o600 }); writeFileSync(join(dir, "measurement.json"), measurement, { mode: 0o600 }); }, async (dir, run) => {
      const out = join(dir, "score.json");
      await run({ kind: "score", reference: workspaceMediaPath(scope, project.source.file), measurement: join(dir, "measurement.json"), spec: join(dir, "spec.json"), media, out, timeoutMs });
      return readFileSync(out, "utf8");
    });
    const json = JSON.stringify({ ...(JSON.parse(said) as object), originalFootage: v.originalFootage }), score = readScore(json);
    if (!score) throw new MotionJobError("failed", "the job gave no score");
    // A stop that came with the last step still counts.
    if (signal.aborted || !openMotionStore(scope).saveScore(v.projectId, v.revision, json)) return null;
    return score;
  } catch (e) {
    if (!signal.aborted) console.warn("[motion] a version was not scored:", late.aborted ? "timeout" : e instanceof MotionJobError ? e.reason : e instanceof Error ? e.name : typeof e);
    return null;
  }
}
