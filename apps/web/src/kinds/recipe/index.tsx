"use client";
import type { Step } from "@stash/schema";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { cn } from "@/lib/cn";
import { CardShell, Chip, DetailShell, Markdown, MediaImage, MetaList, PosterTile, Section, SheetShell, TextTile } from "../shared/ui";
import { formatTime } from "../shared/media";
import { sheetDetail, viewNumber, viewWriter } from "../shared/view";

export function RecipeCard({ summary, size, inView }: CardProps) {
  if (!summary.cover) {
    return (
      <CardShell summary={summary}>
        <TextTile summary={summary} size={size} label="Recipe" meta={summary.tags.slice(0, 3).join(" · ") || null} />
      </CardShell>
    );
  }
  return (
    <CardShell summary={summary}>
      <PosterTile summary={summary} inView={inView} chip="Recipe" playable="none" />
    </CardShell>
  );
}

function paramText(v: unknown): string {
  if (v === null || v === undefined) return "–";
  return typeof v === "string" ? v : JSON.stringify(v);
}

export function ParamsTable({ params, testId }: { params: Record<string, unknown>; testId: string }) {
  const entries = Object.entries(params);
  if (entries.length === 0) return null;
  return (
    <table data-testid={testId} className="w-full rounded-grid bg-gray-950 text-left font-mono text-xs">
      <tbody>
        {entries.map(([k, v]) => (
          <tr key={k} className="border-t border-gray-800 first:border-t-0">
            <th scope="row" className="px-3 py-1.5 font-normal text-muted-foreground">{k}</th>
            <td className="px-3 py-1.5 text-white">{paramText(v)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function StepBody({ step, testIdPrefix }: { step: Step; testIdPrefix: string }) {
  return (
    <div className="space-y-3">
      <Markdown testId={`${testIdPrefix}-body`}>{step.body}</Markdown>
      <ParamsTable params={step.params} testId={`${testIdPrefix}-params`} />
      {step.refs.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          Uses: {step.refs.map((r) => `${r.itemId}${r.part ? ` · ${r.part}` : ""}`).join(", ")}
        </p>
      ) : null}
      <MediaImage media={step.media} alt={step.title} className="max-w-md" />
    </div>
  );
}

export function RecipeDetail({ item }: DetailProps<"recipe">) {
  const p = item.payload;
  return (
    <DetailShell kind="recipe" title={item.title} summary={p.goal} label="Recipe">
      <MetaList
        testId="recipe-meta"
        rows={[
          ["Domain", p.domain],
          ["Difficulty", p.difficulty],
          ["Time", p.durationMin != null ? `${p.durationMin} min` : null],
          ["Tools", p.tools.join(", ")],
          ["In", p.inputs.map((i) => `${i.name} (${i.kind})`).join(", ")],
          ["Out", p.outputs.map((o) => `${o.name} (${o.kind})`).join(", ")],
        ]}
      />
      {p.ingredients && p.ingredients.length > 0 ? (
        <Section title="Ingredients" testId="recipe-ingredients">
          <ul className="space-y-1 text-sm text-gray-300">
            {p.ingredients.map((g, i) => (
              <li key={i} className="flex gap-2">
                <span className="text-white">{g.name}</span>
                {g.amount ? <span className="text-muted-foreground">{g.amount}</span> : null}
                {g.ref ? <span className="text-xs text-muted-foreground">({g.ref.itemId}{g.ref.part ? ` · ${g.ref.part}` : ""})</span> : null}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      <Section title={`Steps (${p.steps.length})`} testId="recipe-steps">
        <ol className="space-y-4">
          {p.steps.map((s) => (
            <li key={s.n} data-testid={`recipe-step-${s.n}`} className="space-y-3 rounded-grid bg-gray-900 p-4">
              <div className="flex items-baseline gap-3">
                <span className="font-mono text-sm text-muted-foreground">{s.n}</span>
                <h3 className="flex-1 text-xl text-white">{s.title}</h3>
                {s.atS != null ? (
                  <span data-testid={`recipe-step-${s.n}-at`} className="font-mono text-xs text-muted-foreground" title="Where this step shows in the result">
                    at {formatTime(s.atS)}
                  </span>
                ) : null}
                {s.tool ? <Chip>{s.tool}</Chip> : null}
              </div>
              <StepBody step={s} testIdPrefix={`recipe-step-${s.n}`} />
            </li>
          ))}
        </ol>
      </Section>
      {p.result ? (
        <Section title="Result" testId="recipe-result">
          <MediaImage media={p.result} alt={`${item.title} result`} className="max-w-xl" />
        </Section>
      ) : null}
    </DetailShell>
  );
}

/** Sheet: one step at a time. View key: viewStep (step n). */
export function RecipeSheet({ item, node, screenWidth, onViewChange }: SheetProps<"recipe">) {
  const p = item.payload;
  const detail = sheetDetail(screenWidth);
  const set = viewWriter("recipe", onViewChange);
  const ns = p.steps.map((s) => s.n);
  const wanted = viewNumber(node, "viewStep", ns[0] ?? 1);
  const idx = Math.max(0, ns.indexOf(wanted));
  const step = p.steps[idx];
  if (detail === "tiny" || !step) {
    return (
      <SheetShell kind="recipe" title={item.title} detail={detail}>
        <p className="text-xs text-muted-foreground">{p.steps.length} steps</p>
      </SheetShell>
    );
  }
  const go = (i: number) => {
    const s = p.steps[i];
    if (s) set("viewStep", s.n);
  };
  return (
    <SheetShell kind="recipe" title={item.title} detail={detail}>
      <div className="flex items-center gap-2">
        <button type="button" data-testid="recipe-step-prev" aria-label="Previous step" disabled={idx === 0} onClick={() => go(idx - 1)} className={navClass}>
          ‹
        </button>
        <p data-testid="recipe-sheet-step" className="flex-1 truncate text-white">
          {step.n}. {step.title}
          {step.atS != null ? <span className="ml-1.5 font-mono text-xs text-muted-foreground">{formatTime(step.atS)}</span> : null}
        </p>
        <button type="button" data-testid="recipe-step-next" aria-label="Next step" disabled={idx >= p.steps.length - 1} onClick={() => go(idx + 1)} className={navClass}>
          ›
        </button>
      </div>
      {detail === "full" ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <StepBody step={step} testIdPrefix="recipe-sheet" />
        </div>
      ) : null}
    </SheetShell>
  );
}

const navClass = cn(
  "inline-flex h-7 w-7 items-center justify-center rounded-md border border-gray-700 bg-gray-800 text-gray-300 hover:text-white disabled:opacity-40",
);
