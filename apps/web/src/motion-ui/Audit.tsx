import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Row } from "@/ui";
import type { MotionAuditView } from "@/agent-server/motion/projects";
import type { MotionFinding } from "@stash/schema";
import type { Model, Version } from "./client";
import { labelFor, type Progress } from "./Progress";

export function auditFor(revision: number, versions: Version[], progress?: Progress, models?: Model[], original = false) {
  // An original piece has no video to differ from.
  const noun = original ? "problem" : "difference";
  const version = versions.find(v => v.revision === revision);
  const done = progress?.version?.revision === revision ? progress.done : undefined;
  const streamed = progress?.audits[revision];
  const audit = streamed ? { ...streamed, model: labelFor(models, streamed.model) } : version?.audit;
  const check = done ? done.check : streamed ? (streamed.verdict === "pass" ? "passed" : "open") : version?.check;
  const model = audit?.model ?? labelFor(models, progress?.input.lineup.find(s => s.role === "auditor")?.model ?? "The auditor");
  const count = audit?.findings.length ?? 0;
  const differences = count ? `${count} ${noun}${count === 1 ? "" : "s"}` : "";
  const label = check === "passed" ? `${model} found nothing more to fix${audit?.selected ? " in the selected parts" : ""}` :
    check === "open" ? (differences ? `${model} found ${differences}` : "The check is still open") :
    check === "unfinished" ? "The check did not finish" : "";

  // One fix round can store several versions between reports.
  const prior = versions.find(v => (v.revision < revision || (check === "unfinished" && v.revision === revision)) && (progress?.audits[v.revision] || v.audit));
  const earlier = prior && (progress?.audits[prior.revision] ?? prior.audit);
  const previous = prior && earlier?.findings.length ? { revision: prior.revision, audit: earlier } : undefined;
  const shortLabel = check === "passed" ? `No more fixes${audit?.selected ? " in selection" : ""}` : check === "open" ? differences || "Open" : "Unfinished";
  return { revision, audit, previous, label, shortLabel, note: done?.note, check, noun };
}

type Actions = { names?: Map<string, string>; jump(finding: MotionFinding): void };

function Findings({ audit, names, jump }: Actions & { audit: MotionAuditView }) {
  return <ol aria-label="Findings" className="divide-y divide-foreground/10">
    {audit.findings.map(f => {
      const part = names?.get(f.part);
      const answer = audit.answers?.find(a => a.finding === f.n);
      return <li key={f.n}>
        <Row className="grid grid-cols-1 gap-float px-2 py-stack text-sm leading-relaxed" onClick={() => jump(f)}>
          <span className="flex justify-between gap-float font-medium">
            <span>{f.n}. {part ?? f.part}{!part && " · Part is gone"}</span>
            <span className="shrink-0 tabular-nums">{(f.t / 1000).toFixed(3)} s</span>
          </span>
          <span>{f.issue}</span>
          <span className="text-muted-foreground"><span className="font-medium">Suggested fix</span> · {f.fix}</span>
          {answer && <span><span className="font-medium">{answer.done === "fixed" ? "Maker says it was fixed later" : "Left as it is"}</span> · {answer.why}</span>}
        </Row>
      </li>;
    })}
  </ol>;
}

function EarlierFindings({ revision, audit, noun, ...actions }: Actions & { revision: number; audit: MotionAuditView; noun: string }) {
  const [open, setOpen] = useState(false);
  const count = audit.findings.length;
  const fixed = audit.answers?.filter(a => a.done === "fixed").length ?? 0;
  const left = audit.answers?.filter(a => a.done === "left").length ?? 0;
  const Icon = open ? ChevronDown : ChevronRight;
  return <div>
    <Row aria-expanded={open} className="gap-float px-2 text-sm" onClick={() => setOpen(!open)}>
      <Icon aria-hidden className="size-4 shrink-0" />
      <span>{count} {noun}{count === 1 ? "" : "s"} found in V{revision}
        {fixed > 0 && ` · Maker reports ${fixed} fixed`}{left > 0 && ` · ${left} left`}</span>
    </Row>
    {open && <Findings audit={audit} {...actions} />}
  </div>;
}

export function Audit({ review, inProgress, ...actions }: Actions & { review: ReturnType<typeof auditFor>; inProgress: boolean }) {
  const { revision, label, audit, previous, note, check, noun } = review;
  const detail = note?.startsWith(label + ".") ? note.slice(label.length + 1).trim() : note;
  return <section aria-label="Audit" className="grid min-w-0 gap-stack py-float text-sm leading-relaxed wrap-anywhere">
    <h3 className="text-base font-semibold">{inProgress && `V${revision} · `}{label}</h3>
    {detail && <p>{detail}</p>}
    {check !== "unfinished" && !!audit?.findings.length && <Findings audit={audit} {...actions} />}
    {previous && <EarlierFindings noun={noun} {...previous} {...actions} />}
    {check !== "unfinished" && audit?.summary && <p className="text-muted-foreground">{audit.summary}</p>}
  </section>;
}
