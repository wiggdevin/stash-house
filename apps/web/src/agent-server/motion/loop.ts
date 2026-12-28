/**
 * One run, as a person sees it: a maker, then the auditor chosen beside it, then the maker once more on what the auditor
 * found, then a closing audit. With no auditor, the maker gets one fix round when its stored version measures as a miss
 * it can act on, or lacks an interaction that was asked for. A maker that was cut short by a rule or a limit gets no
 * further round by itself. Each seat is a run of its own (runner.ts), with its own
 * credential and time limit. This file only decides who is next, and tells what happened. One Stop ends all of it.
 * DeepSeek's 20 minutes are for all its seats together; the auditor's time does not count.
 */
import { motionRunStored, type MotionGiven, type MotionRun, type MotionStore } from "@stash/data";
import { MOTION_FIX_ROUNDS_MAX, motionModelEntry, type MotionModel, type MotionRole, type StoreScope } from "@stash/schema";
import { AgentHttpError } from "../errors";
import { interactionWarnings } from "./calls";
import { answerEvents, checkOf, findingEvents, MotionRunLog, type MotionCheck, type MotionRunEvent, type SeatStatus } from "./follow";
import { endStaleSeats, liveRunOf, liveSeats, MAX_LIVE, startMotionRun, type MotionReport, type MotionRunHandle } from "./runner";
import { chosenParts, correctionsFor, readScore } from "./score";
import { readSpec } from "./specs";
import { motionGlobals, openMotionStore } from "./state";
import { looksNow } from "./sources";
import { DEEPSEEK_CLEANUP_MS, DEEPSEEK_FIX_MIN_MS, motionAvailability } from "./surfaces";

const KEEP_LOOPS = 50;
/** The server ended the run: it broke a rule, or passed a limit of size or time. */
const CUT_SHORT = new Set<string>(["tool_violation", "too_large", "deadline", "time_limit"]);
const cutShort = (r: MotionReport) => (r.error && CUT_SHORT.has(r.error.code) ? r.error.message : null);
export interface MotionLoopInput { projectId: string; baseRevision: number; instruction: string; selection: string[] | null; maker: MotionModel; auditor: MotionModel | null; /** How often the maker may work on findings. */ fixRounds?: number }
export interface LiveMotionLoop { /** The id of its first run. */ id: string; scope: StoreScope; input: MotionLoopInput; startedAt: number; log: MotionRunLog; over: boolean; settled: Promise<void>; stop(code: "stopped" | "stale"): void }

/** Starts the maker at once, so that what is wrong with the request is thrown here. */
export function startMotionLoop(scope: StoreScope, input: MotionLoopInput, opts: { apiBase: string }): LiveMotionLoop {
  const g = motionGlobals(), { projectId, maker, auditor } = input, startedAt = Date.now(), log = new MotionRunLog(startedAt), rounds = auditor ? Math.min(MOTION_FIX_ROUNDS_MAX, input.fixRounds ?? 1) : 1;
  if (liveLoopOf(scope, projectId) || liveRunOf(scope, projectId)) throw new AgentHttpError(409, "A run is already at work on this project. Stop it, or wait until it is done.", null, { code: "busy" });
  if (liveSeats() >= MAX_LIVE) throw new AgentHttpError(429, `at most ${MAX_LIVE} motion runs can work at once`);
  if (auditor) {
    // Better said now than after the maker's work.
    const entry = motionModelEntry(auditor), can = motionAvailability(entry);
    if (!can.available) throw new AgentHttpError(503, `${entry.label} cannot audit now: ${can.reason ?? "it is not available"}`);
  }
  const { runner, maxMs } = motionModelEntry(maker), made: MotionReport[] = [];
  /** How long a DeepSeek maker may still work, with the time to stop it and tidy up kept back. Undefined for other makers: each of their seats has its own limit. */
  const timeLeft = () => (runner === "deepseek-cli" ? maxMs - DEEPSEEK_CLEANUP_MS - made.reduce((ms, r) => ms + (r.settledAt ?? Date.now()) - r.startedAt, 0) : undefined);
  let looks: Promise<Buffer[]> | undefined = looksNow(scope, openMotionStore(scope), projectId);
  looks.catch(() => {}); // Told to the call that needs them.
  let current: MotionRunHandle | null = null, at: MotionRole = "maker", working = false, measuring = false;
  /** Who is at work now, and what became of it. */
  const seat = (role: MotionRole, status: SeatStatus) => { working = status === "Working"; at = role; log.emit({ type: "seat", model: role === "maker" ? maker : auditor!, role, status }); };
  const begin = (role: MotionRole, baseRevision: number, given: MotionGiven | null): MotionRunHandle => {
    const model = role === "maker" ? maker : auditor!;
    const deadlineMs = role === "maker" ? timeLeft() : undefined;
    current = startMotionRun(scope, { projectId, model, role, baseRevision, selection: input.selection, instruction: input.instruction }, {
      apiBase: opts.apiBase, deadlineMs, looks, tell: (e) => log.emit(e), seat: { ...(current && { loopId: loop.id }), auditor: role === "maker" ? auditor : null, given, fixRounds: rounds },
    });
    if (role === "maker") made.push(current.report);
    return current;
  };
  const loop: LiveMotionLoop = {
    id: "", scope, input: { ...input, fixRounds: rounds }, startedAt, log, over: false, settled: Promise.resolve(),
    stop(code) {
      if (loop.over) return;
      current?.stop(code);
      // The work is done and stored, and only its score was missing: that is no run that was cut short.
      if (measuring) return done(null);
      const said = current?.report.error, { revision = 0 } = openMotionStore(scope).project(projectId) ?? {};
      if (working) seat(at, "Stopped");
      end({ type: "error", code, message: said?.code === code ? said.message : code === "stopped" ? "The run was stopped." : `The project was changed to revision ${revision} while this run was at work, so it ended. What it had stored is kept. Start a new run from the current version.` });
    },
  };
  function end(e: Extract<MotionRunEvent, { type: "done" | "error" }>) { if (!loop.over) { loop.over = true; log.emit(e); } }
  /** Waits for a seat. Null: somebody ended the run meanwhile. */
  async function result(h: MotionRunHandle): Promise<{ run: MotionRun; report: MotionReport } | null> {
    await h.closed;
    if (loop.over) return null;
    // Its own run was stopped, and not this loop.
    const code = h.report.error?.code;
    if (code === "stopped" || code === "stale") { loop.stop(code); return null; }
    seat(at, h.report.status === "done" ? "Done" : "Did not finish");
    return { run: openMotionStore(scope).run(h.runId)!, report: h.report };
  }
  const done = (check: MotionCheck | null, note?: string) => end({ type: "done", check, ...(note && { note }) });

  /** Without an auditor: whether the stored version leaves something a fix round could do. An interaction that is missing is known at once, the rest with the score. */
  function toFix(revision: number, scored: boolean): boolean {
    const store = openMotionStore(scope), project = store.project(projectId)!;
    if (project.revision !== revision) return false;
    const spec = readSpec(store.version(projectId, revision)!.specJson, revision);
    // A run on selected parts cannot add or change interactions.
    if (input.selection === null && interactionWarnings([project.request, ...store.instructions(projectId)], spec).notes.length) return true;
    const score = scored ? readScore(store.score(projectId, revision)) : null;
    if (score?.verdict !== "miss") return false;
    return correctionsFor(score, input.selection && chosenParts(spec, input.selection)).length > 0;
  }
  const usedUp = () => ((timeLeft() ?? Infinity) < DEEPSEEK_FIX_MIN_MS ? `DeepSeek's ${maxMs / 60_000} minutes for one run are used up: too little is left for another round of fixes.` : null);

  async function work(first: MotionRunHandle) {
    let was = await result(first), revision = was && motionRunStored(was.run).revision, given: MotionGiven | null = null;
    if (!was) return;
    if (revision === null) return end({ type: "error", ...was.report.error! });
    if (!auditor) {
      // While another round is due, a Stop cuts something short.
      const due = toFix(revision, false);
      measuring = !due || cutShort(was.report) !== null;
      await first.scored;
      if (loop.over) return;
      if (!due && !toFix(revision, true)) return done(null);
      measuring = false;
      // The processes of the seat before go first. How they ended may still say that it was cut short.
      await first.settled;
      if (loop.over) return;
      const cut = cutShort(first.report);
      if (cut) return done(null, `There was no fix round. ${cut}`);
      const out = usedUp();
      if (out) return done(null, out);
      seat("maker", "Working");
      was = await result(begin("maker", revision, null));
      if (!was) return;
      if (motionRunStored(was.run).revision === null) return done(null, `The fix round changed nothing. ${was.report.error?.message ?? ""}`.trim());
      measuring = true;
      await current!.scored;
      return done(null);
    }
    for (let round = 0; ; round++) {
      // The processes of the seat before go first.
      await current!.settled;
      if (loop.over) return;
      const cut = cutShort(was.report);
      seat("auditor", "Working");
      was = await result(begin("auditor", revision!, given));
      if (!was) return;
      const audit = was.run.audit;
      if (!audit) return done("unfinished", `The check did not finish. ${was.report.error?.message ?? ""}`.trim());
      for (const e of findingEvents(was.run)) log.emit(e);
      if (audit.verdict === "pass") return done("passed");
      if (round >= rounds) return done("open");
      if (cut) return done("open", `The findings are still open. ${cut}`);
      await current!.settled;
      if (loop.over) return;
      const out = usedUp();
      if (out) return done("open", `${out} The findings are still open.`);
      seat("maker", "Working");
      const found = { auditRunId: was.run.id, findings: audit.findings };
      was = await result(begin("maker", revision!, { ...found, answers: null }));
      if (!was) return;
      const stored = motionRunStored(was.run);
      if (stored.revision === null && !stored.answers) return done("open", `The maker did not finish its fixes. ${was.report.error?.message ?? ""}`.trim());
      for (const e of answerEvents(was.run)) log.emit(e);
      revision = stored.revision ?? revision;
      given = { ...found, answers: was.run.answers };
    }
  }

  if (auditor) seat("auditor", "Waiting");
  seat("maker", "Working");
  const first = begin("maker", input.baseRevision, null);
  loop.id = first.runId;
  g.loops.set(loop.id, loop);
  loop.settled = work(first).catch((e: unknown) => {
    // A seat that could not start. What is stored stays stored, and is not called checked.
    const reason = (e as { reason?: unknown }).reason, why = e instanceof AgentHttpError || reason ? (e as Error).message : "";
    if (!why) console.error("[motion] a run could not go on:", e instanceof Error ? e.name : typeof e);
    if (loop.over) return;
    if (reason === "stale") return loop.stop("stale");
    const auditing = at === "auditor";
    if (working) seat(at, "Did not finish");
    done(auditing ? "unfinished" : auditor ? "open" : null, `${auditing ? "The check could not start." : "The maker could not start its fixes."} ${why}`.trim());
  }).then(() => current!.settled).then(() => {
    looks = undefined;
    const ended = [...g.loops.values()].filter((l) => l.over);
    for (const l of ended.slice(0, Math.max(0, ended.length - KEEP_LOOPS))) g.loops.delete(l.id);
  });
  return loop;
}

const same = (a: StoreScope, b: StoreScope) => a.workspaceId === b.workspaceId && a.userId === b.userId;
/** The person's run at work on a project, also between two seats. */
export const liveLoopOf = (scope: StoreScope, projectId: string): LiveMotionLoop | null => [...motionGlobals().loops.values()].find((l) => !l.over && l.input.projectId === projectId && same(l.scope, scope)) ?? null;
/** Stops it and waits, within limits, until the processes of its last seat are gone. */
export async function stopMotionLoop(loop: LiveMotionLoop, waitMs: number): Promise<boolean> {
  loop.stop("stopped");
  let timer: NodeJS.Timeout | undefined;
  const gone = await Promise.race([loop.settled.then(() => true), new Promise<boolean>((ok) => { timer = setTimeout(() => ok(false), waitMs); })]);
  clearTimeout(timer);
  return gone;
}
/** After a person changed the project: every run on it works from an older revision, and nothing of it is accepted any more. They end now, and no other seat starts. */
export function endStaleRuns(scope: StoreScope, projectId: string): void {
  for (const l of motionGlobals().loops.values()) if (l.input.projectId === projectId && l.scope.workspaceId === scope.workspaceId) try { l.stop("stale"); } catch { /* its next call is refused all the same */ }
  endStaleSeats(scope, projectId);
}
/** What the audits say about each version. A version nobody audited is never called checked, whatever came before it. */
export function auditsOf(store: MotionStore, projectId: string): (revision: number) => { check: MotionCheck | null; audit: MotionRun | null; answers: MotionRun["answers"] } {
  const runs = store.auditRuns(projectId), g = motionGlobals(), alive = (r: MotionRun) => r.status === "running" || g.loops.get(r.loopId)?.over === false;
  return (revision) => {
    const audit = runs.findLast((r) => r.role === "auditor" && r.startRevision === revision && r.status === "done" && r.audit) ?? null;
    const wanted = runs.some((r) => !alive(r) && (r.role === "auditor" ? r.startRevision === revision : motionRunStored(r).revision === revision));
    return { check: audit ? checkOf(audit) : wanted ? "unfinished" : null, audit, answers: (audit && runs.findLast((r) => r.role === "maker" && r.given?.auditRunId === audit.id)?.answers) ?? null };
  };
}
