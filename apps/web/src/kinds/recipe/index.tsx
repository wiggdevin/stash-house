"use client";
import type { Step } from "@stash/schema";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Badge, IconButton } from "@/ui";
import { DetailShell, fmtVal, formatTime, KindCard, Markdown, MediaImage, MetaList, Section, sheetDetail, SheetShell, viewNumber, viewWriter } from "../shared/ui";

export const RecipeCard = ({ summary, size, inView }: CardProps) =>
  <KindCard summary={summary} size={size} inView={inView} label="Recipe" chip="Recipe" meta={summary.tags.slice(0, 3).join(" · ") || null} />;

function StepBody({ step, testIdPrefix }: { step: Step; testIdPrefix: string }) {
  const entries = Object.entries(step.params);
  return (
    <div className="space-y-3">
      <Markdown testId={`${testIdPrefix}-body`}>{step.body}</Markdown>
      {entries.length > 0 && (
        <table data-testid={`${testIdPrefix}-params`} className="w-full rounded-row bg-raised text-left font-mono text-xs">
          <tbody>{entries.map(([k, v]) => <tr key={k} className="border-t border-white/10 first:border-t-0"><th scope="row" className="px-3 py-1.5 font-normal text-muted-foreground">{k}</th><td className="px-3 py-1.5 text-white">{fmtVal(v)}</td></tr>)}</tbody>
        </table>
      )}
      {step.refs.length > 0 && <p className="text-xs text-muted-foreground">Uses: {step.refs.map((r) => `${r.itemId}${r.part ? ` · ${r.part}` : ""}`).join(", ")}</p>}
      <MediaImage media={step.media} alt={step.title} className="max-w-md" />
    </div>
  );
}

export function RecipeDetail({ item }: DetailProps<"recipe">) {
  const p = item.payload;
  return (
    <DetailShell kind="recipe" title={item.title} summary={p.goal} label="Recipe">
      <MetaList testId="recipe-meta" rows={[["Domain", p.domain], ["Difficulty", p.difficulty], ["Time", p.durationMin != null ? `${p.durationMin} min` : null], ["Tools", p.tools.join(", ")], ["In", p.inputs.map((i) => `${i.name} (${i.kind})`).join(", ")], ["Out", p.outputs.map((o) => `${o.name} (${o.kind})`).join(", ")]]} />
      {p.ingredients && p.ingredients.length > 0 && (
        <Section title="Ingredients" testId="recipe-ingredients">
          <ul className="space-y-1 text-sm text-gray-300">
            {p.ingredients.map((g, i) => <li key={i} className="flex gap-2"><span className="text-white">{g.name}</span>{g.amount && <span className="text-muted-foreground">{g.amount}</span>}{g.ref && <span className="text-xs text-muted-foreground">({g.ref.itemId}{g.ref.part ? ` · ${g.ref.part}` : ""})</span>}</li>)}
          </ul>
        </Section>
      )}
      <Section title={`Steps (${p.steps.length})`} testId="recipe-steps">
        <ol className="grid grid-cols-1 gap-stack">
          {p.steps.map((s) => (
            <li key={s.n} data-testid={`recipe-step-${s.n}`} className="grid min-w-0 grid-cols-1 gap-stack rounded-card bg-surface p-4">
              <div className="flex items-baseline gap-3">
                <span className="font-mono text-sm text-muted-foreground">{s.n}</span>
                <h3 className="flex-1 text-xl text-white">{s.title}</h3>
                {s.atS != null && <span data-testid={`recipe-step-${s.n}-at`} className="font-mono text-xs text-muted-foreground" title="Where this step shows in the result">at {formatTime(s.atS)}</span>}
                {s.tool && <Badge>{s.tool}</Badge>}
              </div>
              <StepBody step={s} testIdPrefix={`recipe-step-${s.n}`} />
            </li>
          ))}
        </ol>
      </Section>
      {p.result && <Section title="Result" testId="recipe-result"><MediaImage media={p.result} alt={`${item.title} result`} className="max-w-xl" /></Section>}
    </DetailShell>
  );
}

export function RecipeSheet({ item, node, screenWidth, onViewChange }: SheetProps<"recipe">) {
  const p = item.payload, detail = sheetDetail(screenWidth), set = viewWriter("recipe", onViewChange);
  const ns = p.steps.map((s) => s.n), idx = Math.max(0, ns.indexOf(viewNumber(node, "viewStep", ns[0] ?? 1))), step = p.steps[idx];
  if (detail === "tiny" || !step) return <SheetShell kind="recipe" title={item.title} detail={detail}><p className="text-xs text-muted-foreground">{p.steps.length} steps</p></SheetShell>;
  const go = (i: number) => { const s = p.steps[i]; if (s) set("viewStep", s.n); };
  return (
    <SheetShell kind="recipe" title={item.title} detail={detail}>
      <div className="flex items-center gap-2">
        <IconButton data-testid="recipe-step-prev" label="Previous step" icon={ChevronLeft} disabled={idx === 0} onClick={() => go(idx - 1)} />
        <p data-testid="recipe-sheet-step" className="flex-1 truncate text-white">{step.n}. {step.title}{step.atS != null && <span className="ml-1.5 font-mono text-xs text-muted-foreground">{formatTime(step.atS)}</span>}</p>
        <IconButton data-testid="recipe-step-next" label="Next step" icon={ChevronRight} disabled={idx >= p.steps.length - 1} onClick={() => go(idx + 1)} />
      </div>
      {detail === "full" && <div className="min-h-0 flex-1 overflow-auto"><StepBody step={step} testIdPrefix="recipe-sheet" /></div>}
    </SheetShell>
  );
}
