/** What a run tells the screen, as it happens. Every event comes from something that did happen; none is a guess at progress. */
import { motionRunStored, type MotionRun } from "@stash/data";
import type { MotionAnswer, MotionFinding, MotionRole, StoreScope } from "@stash/schema";
import { AsyncQueue } from "../state";
import { scoreOf, type MotionScore } from "./score";
import { motionGlobals, openMotionStore } from "./state";

/** `passed`: the auditor found nothing worth another round. `open`: it did, and that is still so. `unfinished`: an auditor was chosen and there is no report on this version. */
export type MotionCheck = "passed" | "open" | "unfinished";
export type SeatStatus = "Waiting" | "Working" | "Done" | "Stopped" | "Did not finish";
export type MotionRunEvent = { atMs?: number } & (
  | { type: "phase"; phase: string }
  | { type: "seat"; model: string; role: MotionRole; status: SeatStatus }
  | { type: "version"; revision: number; score: MotionScore }
  /** The auditor's report on a revision, then its findings one by one, numbered from 1. */
  | { type: "audit"; revision: number; verdict: "pass" | "fix"; summary: string }
  | ({ type: "finding"; revision: number; n: number } & MotionFinding)
  /** What the maker did with a finding of the report before. */
  | ({ type: "answer" } & MotionAnswer)
  | { type: "error"; message: string; code: string }
  /** `check` is null when no auditor was chosen. `note` says why a check is unfinished or was left open early, or why a fix round did not happen or changed nothing. */
  | { type: "done"; check: MotionCheck | null; note?: string });
const EVENTS_MAX = 1000;

/** The events of one run, kept so that whoever comes later sees them all. It ends with one `done` or one `error`. */
export class MotionRunLog {
  readonly events: MotionRunEvent[] = [];
  ended = false;
  private readonly followers = new Set<AsyncQueue<MotionRunEvent>>();
  constructor(private readonly startedAt: number) {}
  emit(e: MotionRunEvent): void {
    if (this.ended) return;
    const over = e.type === "done" || e.type === "error";
    if (e.type === "phase") {
      const last = this.events.findLast((x) => x.type === "phase");
      if (last?.type === "phase" && last.phase === e.phase) return;
      if (this.events.length >= EVENTS_MAX) return;
    }
    const timed = { ...e, atMs: Date.now() - this.startedAt };
    this.events.push(timed); this.ended = over;
    for (const q of [...this.followers]) { q.push(timed); if (over) q.end(); }
    if (over) this.followers.clear();
  }
  /** All events so far and then the rest. Nothing can fall between the two: both happen in this one step. */
  follow(): AsyncQueue<MotionRunEvent> {
    const q: AsyncQueue<MotionRunEvent> = new AsyncQueue<MotionRunEvent>(() => { this.followers.delete(q); });
    for (const e of this.events) q.push(e);
    if (this.ended) q.end(); else this.followers.add(q);
    return q;
  }
}

export const checkOf = ({ audit }: Pick<MotionRun, "audit">): MotionCheck => (!audit ? "unfinished" : audit.verdict === "pass" ? "passed" : "open");
export const findingEvents = ({ audit, startRevision: revision }: MotionRun): MotionRunEvent[] =>
  (audit ? [{ type: "audit", revision, verdict: audit.verdict, summary: audit.summary }, ...audit.findings.map((f, i) => ({ type: "finding" as const, revision, n: i + 1, ...f }))] : []);
export const answerEvents = ({ answers }: MotionRun): MotionRunEvent[] => (answers ?? []).map((a) => ({ type: "answer", ...a }));

const SEAT: Record<MotionRun["status"], SeatStatus> = { running: "Working", done: "Done", stopped: "Stopped", expired: "Did not finish", failed: "Did not finish" };
/** What is known of a run whose events are gone, from the rows of its seats, in order. */
function replay(scope: StoreScope, rows: MotionRun[]): MotionRunEvent[] {
  // A report counts only when its auditor came to its end, as it does while the run is followed live.
  const runs = rows.map((r) => (r.status === "done" ? r : { ...r, audit: null }));
  const out = runs.flatMap((r): MotionRunEvent[] => {
    const { revision } = motionRunStored(r);
    return [{ type: "seat", model: r.model, role: r.role, status: SEAT[r.status] }, ...(revision === null ? [] : [{ type: "version" as const, revision, score: scoreOf(scope, r.projectId, revision) }]), ...findingEvents(r), ...answerEvents(r)];
  });
  const last = runs.at(-1)!, wanted = runs[0]!.auditor !== null, stored = runs.some((r) => motionRunStored(r).revision !== null);
  const end = (): MotionRunEvent => {
    if (last.status === "running") return { type: "error", code: "lost", message: "This run cannot be followed from here." };
    if (last.audit) return { type: "done", check: checkOf(last) };
    // A stopped fix round was cut short, although the version before it is stored.
    if (last.status === "stopped" && (wanted || !stored || (last.role === "maker" && runs.length > 1))) return { type: "error", code: "stopped", message: "The run was stopped." };
    if (!stored) return { type: "error", code: last.status, message: "The run ended without a new version." };
    // The last maker stored something nobody looked at, or an auditor left no report. A maker that did nothing leaves the findings open.
    return { type: "done", check: !wanted ? null : last.given && last.role === "maker" && motionRunStored(last).revision === null && !last.answers ? "open" : "unfinished" };
  };
  return [...out, end()];
}
/** The run with this id: its events so far, then the rest as they come. No other run ever answers in its place. */
export function followRun(scope: StoreScope, projectId: string, id: string): AsyncQueue<MotionRunEvent> {
  const rows = openMotionStore(scope).loopRuns(id), q = new AsyncQueue<MotionRunEvent>();
  const ours = rows[0]?.projectId === projectId, loop = ours && motionGlobals().loops.get(id);
  if (loop) return loop.log.follow();
  for (const e of ours ? replay(scope, rows) : [{ type: "error", code: "missing", message: "This project has no such run." } as const]) q.push(e);
  q.end();
  return q;
}
