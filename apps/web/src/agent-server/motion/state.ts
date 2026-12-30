/** What every motion route shares: the live runs of this process, and a store in which runs of earlier processes are closed. */
import { lstatSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertOutsideDataHome, defaultStorePath, getStore, MotionStore } from "@stash/data";
import type { StoreScope } from "@stash/schema";
import { CODEX_RUN_FILE } from "../drivers/codex";
import { removeAbandonedRunCredentials } from "../run-credential";
import { agentGlobals } from "../state";
import type { LiveMotionLoop } from "./loop";
import type { LiveMotionRun } from "./runner";

const KEY = Symbol.for("stash.motion-layer"), RUN_DIR = /^mr_[a-f0-9]{32}$/, PID_FILE = /^pids-mr_[a-f0-9]{32}$/, JOB_DIR = /^mj_[a-f0-9]{32}$/;
export type MotionJobLane = "heavy" | "interactive";
export interface MotionJobQueue { active: number; waiting: Set<() => void> }
/** The jobs of this process (jobs.ts): heavy (1 at a time: measure, mp4, score) and interactive (2 at a time: stills, cut), and how to end them. */
export interface MotionJobs { heavy: MotionJobQueue; interactive: MotionJobQueue; /** Backwards-compatible alias for `heavy.active > 0`. */ busy: boolean; /** Backwards-compatible alias for `heavy.waiting`. */ waiting: Set<() => void>; live: Set<AbortController>; kill: Set<() => void> }
export const JOBS_FOLDER = "jobs";
interface MotionGlobals { runs: Map<string, LiveMotionRun>; /** What a person started: one or more runs, one after the other. By the id of the first. */ loops: Map<string, LiveMotionLoop>; jobs: MotionJobs; /** When this process began, read once: a later change of the wall clock must not make its own runs look older. */ since: number; opened: Set<string>; swept: boolean }
function upgradeJobs(jobs: Partial<MotionJobs>): MotionJobs {
  if (jobs.heavy && jobs.interactive) return jobs as MotionJobs;
  const heavy: MotionJobQueue = { active: jobs.busy ? 1 : 0, waiting: jobs.waiting ?? new Set() };
  const interactive: MotionJobQueue = { active: 0, waiting: new Set() };
  const upgraded = Object.assign(jobs, { heavy, interactive, waiting: heavy.waiting, live: jobs.live ?? new Set<AbortController>(), kill: jobs.kill ?? new Set<() => void>() });
  Object.defineProperty(upgraded, "busy", {
    configurable: true, enumerable: true,
    get() { return heavy.active > 0; },
    set(v: boolean) { heavy.active = v ? Math.max(1, heavy.active) : 0; },
  });
  return upgraded as MotionJobs;
}
export function motionGlobals(): MotionGlobals {
  const g = globalThis as typeof globalThis & { [KEY]?: MotionGlobals };
  if (g[KEY]) { g[KEY].jobs = upgradeJobs(g[KEY].jobs); return g[KEY]; }
  const jobs = upgradeJobs({});
  const own: MotionGlobals = (g[KEY] = { runs: new Map(), loops: new Map(), jobs, since: Date.now() - process.uptime() * 1000, opened: new Set(), swept: false });
  // Not the ones that have ended: the numbers of their processes may belong to another program by now.
  const all = (fn: (r: LiveMotionRun) => void) => { for (const r of [...own.runs.values()]) if (r.report.settledAt === null) try { fn(r); } catch { /* the next one still has to stop */ } };
  // First the ordinary stop, before Next waits for open requests, and the loops before their runs, so that no next one starts; then, when no timer runs any more, KILL.
  (agentGlobals().onExit ??= new Set()).add(() => { for (const j of own.jobs.live) j.abort(); for (const l of [...own.loops.values()]) try { l.stop("stopped"); } catch { /* its run is stopped below */ } all((r) => r.stop("stopped")); });
  process.once("exit", () => { for (const kill of own.jobs.kill) kill(); all((r) => r.exit()); });
  return own;
}

export const motionWorkRoot = (provider?: string): string => {
  const root = join(/*turbopackIgnore: true*/ dirname(defaultStorePath()), "motion-work");
  return assertOutsideDataHome(provider ? join(root, provider) : root, "motion work folder");
};
export const pidFileOf = (workRoot: string, runId: string): string => join(workRoot, `pids-${runId}`);

/** An Antigravity run's home. The login Keychain in it is a link: it goes first, as a link, so nothing that removes the folder can reach what it points to. */
export function removeAgyHome(home: string): void {
  const link = join(home, "Library", "Keychains");
  try { if (lstatSync(link).isSymbolicLink()) unlinkSync(link); } catch (e) { if (!["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e; }
  rmSync(home, { recursive: true, force: true });
}

const list = (dir: string) => { try { return lstatSync(dir).isDirectory() ? readdirSync(dir, { withFileTypes: true }) : []; } catch { return []; } };
/** Files of runs that a stopped server did not tidy up. Those runs are closed in the database, so nothing they still do is accepted. */
export function sweepMotionLeftovers(root = motionWorkRoot()): void {
  for (const f of list(join(root, JOBS_FOLDER))) if (f.isDirectory() && JOB_DIR.test(f.name)) rmSync(join(root, JOBS_FOLDER, f.name), { recursive: true, force: true });
  for (const p of list(root)) {
    if (!p.isDirectory()) continue;
    const dir = join(root, p.name), codex = join(dir, "codex-home"), agy = join(dir, "agy");
    for (const f of list(dir)) if (f.isFile() && PID_FILE.test(f.name)) rmSync(join(dir, f.name), { force: true });
    for (const f of list(codex)) if (f.isFile() && CODEX_RUN_FILE.test(f.name)) rmSync(join(codex, f.name), { force: true });
    for (const f of list(agy)) if (f.isDirectory() && RUN_DIR.test(f.name)) removeAgyHome(join(agy, f.name));
  }
}

/** Every route opens the store here, so a process that outlived the server which started it finds its run closed on its first call. */
export function openMotionStore(scope: StoreScope): MotionStore {
  const g = motionGlobals(), store = new MotionStore(getStore(scope)), key = `${defaultStorePath()}\n${scope.workspaceId}\n${scope.userId}`;
  if (!g.opened.has(key)) { store.endAbandonedRuns(g.since); g.opened.add(key); }
  if (!g.swept) {
    g.swept = true;
    for (const [what, sweep] of [["credential", () => removeAbandonedRunCredentials("mr")], ["leftover file", () => sweepMotionLeftovers()]] as const) try { sweep(); } catch { console.warn(`[motion] ${what} sweep failed`); }
  }
  return store;
}
