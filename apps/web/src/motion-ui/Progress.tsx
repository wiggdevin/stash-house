import type { MotionAuditView } from "@/agent-server/motion/projects";
import type { SeatStatus } from "@/agent-server/motion/follow";
import type { Model, Role, RunEvent, RunInput } from "./client";

const measuring = "Measuring the match with the video";

export interface Progress {
  input: RunInput;
  seats: Partial<Record<Role, SeatStatus>>;
  phase: string;
  measuring?: number;
  version?: Extract<RunEvent, { type: "version" }>;
  audits: Record<number, MotionAuditView>;
  lastAudit?: number;
  checks: number;
  /** The maker is at its one further turn, with no auditor. */
  fixing?: boolean;
  done?: Extract<RunEvent, { type: "done" }>;
}

export function advance(p: Progress, event: RunEvent): Progress {
  switch (event.type) {
    case "phase": return { ...p, phase: event.phase, measuring: event.phase === measuring ? p.version?.revision : p.measuring };
    case "seat": return { ...p, phase: "", seats: { ...p.seats, [event.role]: event.status },
      // A maker seen again after its end, with nobody auditing.
      fixing: p.fixing || (event.role === "maker" && p.seats.maker !== undefined && p.seats.maker !== "Working" && !p.input.lineup.some(s => s.role === "auditor")),
      // The maker can be Done while scoring continues. The next seat waits for it.
      measuring: event.status === "Working" ? undefined : p.measuring };
    case "version": {
      const latest = p.version?.revision ?? 0;
      if (event.revision < latest || (event.revision === latest && !event.score)) return p;
      return { ...p, version: event, measuring: !event.score && p.phase === measuring ? event.revision : undefined,
        phase: event.score && p.phase === measuring ? "" : p.phase };
    }
    case "audit": {
      const model = p.input.lineup.find(s => s.role === "auditor")?.model ?? "Auditor";
      const audit = { model, verdict: event.verdict, summary: event.summary, findings: [], answers: null, selected: p.input.selection !== null };
      return { ...p, checks: p.checks + 1, lastAudit: event.revision, audits: { ...p.audits, [event.revision]: audit } };
    }
    case "answer":
    case "finding": {
      // The maker may already have stored another version before answering.
      const revision = event.type === "finding" ? event.revision : p.lastAudit;
      if (revision === undefined) return p;
      const audit = p.audits[revision];
      if (!audit) return p;
      const updated = event.type === "finding" ? { ...audit, findings: [...audit.findings, event] }
        : { ...audit, answers: [...(audit.answers ?? []), event] };
      return { ...p, audits: { ...p.audits, [revision]: updated } };
    }
    case "done": return { ...p, done: event };
    case "error": return p;
  }
}

export const labelFor = (models: Model[] | undefined, id: string) => models?.find(m => m.id === id)?.label ?? id;

export function activity(p: Progress, models?: Model[], original = false) {
  if (p.done) return "Finishing";
  const working = p.input.lineup.find(s => p.seats[s.role] === "Working");
  if (p.measuring && (!working || p.phase === measuring)) return measuring;
  if (!working && p.version?.score) return "Measurement ready";
  if (!working) return p.phase || (p.version ? `Version ${p.version.revision} stored` : "Starting");
  const name = labelFor(models, working.model);
  const count = p.lastAudit && p.audits[p.lastAudit]?.findings.length;
  let task = working.role === "auditor" ? (original ? "checking it against the request" : "comparing it with the video") : count
    ? `working on ${count} ${count === 1 ? "finding" : "findings"}` : p.fixing ? "fixing what the first version missed" : "making it";
  if (p.phase && !["Starting", "Working on the component", "Fixing what the check found"].includes(p.phase))
    task = p.phase[0]!.toLowerCase() + p.phase.slice(1);
  return `${name} is ${task}`;
}

export function Seats({ progress: p, models, running }: { progress: Progress; models?: Model[]; running: boolean }) {
  return <ul aria-label="Lineup" className="my-stack grid gap-float text-sm">
    {p.input.lineup.map(({ role, model }) => {
      let status: string = p.seats[role] ?? "Waiting";
      if (running && !p.done) {
        if (role === "auditor" && p.seats.maker === "Working") status = "Next";
        if (role === "maker" && p.seats.auditor === "Working" && p.checks < p.input.fixRounds) status = "Next if needed";
      } else if (status === "Working" || status === "Waiting") status = "Stopped";
      return <li key={role} className="flex items-center justify-between gap-float">
        <span><span className="text-muted-foreground">{role === "auditor" ? "Auditor" : p.fixing ? "Maker, fix round" : "Maker"} · </span>{labelFor(models, model)}</span>
        <span className={status === "Working" ? "font-medium" : "text-muted-foreground"}>{status}</span>
      </li>;
    })}
  </ul>;
}
