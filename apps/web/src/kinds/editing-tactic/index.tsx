"use client";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { DetailShell, formatTime, KindCard, Markdown, MediaImage, Section, sheetDetail, SheetShell } from "../shared/ui";

export const EditingTacticCard = ({ summary, size, inView }: CardProps) =>
  <KindCard summary={summary} size={size} inView={inView} label="Editing tactic" chip="Tactic" meta={summary.tags.slice(0, 3).join(" · ") || null} />;

export function EditingTacticDetail({ item }: DetailProps<"editing-tactic">) {
  const p = item.payload;
  return (
    <DetailShell kind="editing-tactic" title={item.title} summary={item.summary} label={`Editing tactic · ${p.domain}`}>
      <Section title="When" testId="tactic-when"><Markdown>{p.when}</Markdown></Section>
      <Section title="How" testId="tactic-how">
        <ol className="grid grid-cols-1 gap-2">{p.how.map((h, i) => <li key={i} data-testid={`tactic-step-${i + 1}`} className="flex gap-stack rounded-card bg-surface p-4"><span className="font-mono text-sm text-muted-foreground">{i + 1}</span><div className="min-w-0 flex-1"><Markdown>{h}</Markdown></div></li>)}</ol>
      </Section>
      {p.params.length > 0 && (
        <Section title="Parameters" testId="tactic-params">
          <table className="w-full rounded-card bg-surface text-left text-sm">
            <thead className="text-xs text-muted-foreground"><tr>{["Name", "Default", "Range"].map((h) => <th key={h} scope="col" className="px-4 py-2 font-normal">{h}</th>)}</tr></thead>
            <tbody>
              {p.params.map((prm) => (
                <tr key={prm.name} className="border-t border-white/10">
                  <th scope="row" className="px-4 py-2 font-mono font-normal text-white">{prm.name}</th>
                  <td className="px-4 py-2 font-mono text-gray-300">{prm.default === null ? "–" : String(prm.default)}</td>
                  <td className="px-4 py-2 text-gray-300">
                    {prm.min == null && prm.max == null ? "–" : `${prm.min ?? "–"} to ${prm.max ?? "–"}`}
                    {typeof prm.default === "number" && prm.min != null && prm.max != null && prm.max > prm.min && (
                      <span aria-hidden className="mt-1 block h-1 w-full rounded-control bg-gray-800"><span className="block h-1 rounded-control bg-gray-300" style={{ width: `${Math.min(100, Math.max(0, ((prm.default - prm.min) / (prm.max - prm.min)) * 100))}%` }} /></span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}
      {p.pitfalls.length > 0 && <Section title="Pitfalls" testId="tactic-pitfalls"><ul className="list-disc space-y-1 pl-5 text-sm text-gray-300">{p.pitfalls.map((x, i) => <li key={i}>{x}</li>)}</ul></Section>}
      {(p.before || p.after) && (
        <Section title="Before and after" testId="tactic-before-after">
          <div className="grid grid-cols-2 gap-stack">{p.before ? <MediaImage media={p.before} alt="Before" className="w-full" /> : <span />}{p.after && <MediaImage media={p.after} alt="After" className="w-full" />}</div>
        </Section>
      )}
      {p.timestamps && p.timestamps.length > 0 && (
        <Section title="Moments" testId="tactic-timestamps">
          <ul className="space-y-1 text-sm text-gray-300">{p.timestamps.map((t, i) => <li key={i} className="flex gap-3"><span className="w-12 shrink-0 font-mono text-xs text-muted-foreground">{formatTime(t.atS)}</span><span>{t.label}</span></li>)}</ul>
        </Section>
      )}
      {p.examples.length > 0 && (
        <Section title="Examples" testId="tactic-examples">
          <div className="grid grid-cols-2 gap-stack">{p.examples.map((e, i) => <figure key={i} className="space-y-1"><MediaImage media={e.media} alt={e.note ?? `Example ${i + 1}`} className="w-full" />{e.note && <figcaption className="text-xs text-muted-foreground">{e.note}</figcaption>}</figure>)}</div>
        </Section>
      )}
      {p.related.length > 0 && <p data-testid="tactic-related" className="text-xs text-muted-foreground">Related: {p.related.map((r) => r.itemId).join(", ")}</p>}
    </DetailShell>
  );
}

export function EditingTacticSheet({ item, screenWidth }: SheetProps<"editing-tactic">) {
  const p = item.payload, detail = sheetDetail(screenWidth);
  return (
    <SheetShell kind="editing-tactic" title={item.title} detail={detail}>
      {detail !== "tiny" && <p className="line-clamp-2 shrink-0 text-xs text-muted-foreground">{p.when}</p>}
      {detail === "full" && (
        <>
          <ol className="list-decimal space-y-1 pl-5 text-xs text-gray-300">{p.how.map((h, i) => <li key={i}>{h}</li>)}</ol>
          {p.timestamps && p.timestamps.length > 0 && <p data-testid="tactic-sheet-timestamps" className="text-xs text-muted-foreground">{p.timestamps.map((t) => `${formatTime(t.atS)} ${t.label}`).join(" · ")}</p>}
          {p.params.length > 0 && <p data-testid="tactic-sheet-params" className="font-mono text-xs text-gray-300">{p.params.map((x) => `${x.name}=${x.default ?? "–"}`).join("  ")}</p>}
        </>
      )}
    </SheetShell>
  );
}
