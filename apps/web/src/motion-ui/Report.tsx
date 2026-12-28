import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { originalsLeft } from "@stash/maker/motion-studio";
import type { MotionStudioSpec } from "@stash/schema";
import { Button } from "@/ui";
import type { Project, Version } from "./client";

export function Report({ spec, version, unmeasured, original }: {
  spec: MotionStudioSpec; version?: Version; original?: boolean; unmeasured: Project["unmeasured"];
}) {
  const [expanded, setExpanded] = useState(false);
  const { notRecreated, reused, recreated } = spec.report;
  const originals = new Set(originalsLeft(spec).map(o => o.slot));
  const warnings = version?.warnings ?? [];
  const footage = version?.originalFootage ?? 0;
  return <section aria-label={original ? "Report" : "Recreation report"} className="grid gap-block py-float text-sm leading-relaxed [&_h3]:mb-stack [&_h3]:text-xl [&_h3]:font-semibold">
    {!!notRecreated.length && <div>
      <h3>{original ? "Not done" : "Not recreated"}</h3>
      <ul className="grid gap-stack">
        {notRecreated.map(({ what, why }, i) => <li key={i}>
          <h4 className="font-medium">{what}</h4>
          <p className="text-muted-foreground">{why}</p>
        </li>)}
      </ul>
    </div>}
    {(!!reused.length || footage > 0) && <div>
      <h3>Reused from the original</h3>
      {footage > 0 && <p className="mb-float">{footage < 0.01 ? "Less than 1%" : `${Math.round(footage * 100)}%`} of this is the original footage.</p>}
      {!!reused.length && <ul className="grid list-disc gap-float pl-panel">
        {reused.map(({ what, slot }, i) => <li key={i}>{what}
          {originals.has(slot) && <p className="text-muted-foreground">Still the original’s. Replace it before you export.</p>}
        </li>)}
      </ul>}
    </div>}
    {!!recreated.length && <div>
      <h3>{original ? "Made" : "Recreated"}</h3>
      <ul className="grid list-disc gap-float pl-panel">{recreated.map((text, i) => <li key={i}>{text}</li>)}</ul>
    </div>}
    {!!unmeasured.length && <div>
      <h3>Not measured</h3>
      {unmeasured.map(({ what, reason }, i) => <p key={i}>{what} — {reason}</p>)}
    </div>}
    {!!warnings.length && <div className="border-t border-white/10">
      <Button size="lg" variant="quiet" className="px-1 text-sm" icon={expanded ? ChevronDown : ChevronRight}
        aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>Technical notes ({warnings.length})</Button>
      {expanded && <ul className="grid gap-stack text-muted-foreground">{warnings.map((text, i) => <li key={i}>{text}</li>)}</ul>}
    </div>}
  </section>;
}
