"use client";
import { Fragment, useId, useMemo, useState, type ReactNode } from "react";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { cn } from "@/lib/cn";
import { Field } from "@/ui";
import { CopyButton, DetailShell, KindCard, MediaImage, MetaList, Section, sheetDetail, SheetShell } from "../shared/ui";

const VAR_RE = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

function highlight(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(VAR_RE)) {
    const i = m.index ?? 0;
    if (i > last) out.push(<Fragment key={`t${last}`}>{text.slice(last, i)}</Fragment>);
    out.push(<mark key={`v${i}`} data-testid="prompt-var" className="rounded-media bg-brand/25 px-0.5 text-white">{m[0]}</mark>);
    last = i + m[0].length;
  }
  if (last < text.length) out.push(<Fragment key={`t${last}`}>{text.slice(last)}</Fragment>);
  return out;
}

export const fillPrompt = (text: string, values: Record<string, string>) =>
  text.replace(VAR_RE, (whole, name: string) => (Object.hasOwn(values, name) && values[name] ? values[name] : whole));

export const PromptCard = ({ summary, size, inView }: CardProps) => (
  <KindCard summary={summary} size={size} inView={inView} label="Prompt" chip="Prompt" meta={summary.source} textChildren={summary.summary && size !== "small" ? <p className="line-clamp-4 font-mono text-xs text-gray-300">{summary.summary}</p> : null} />
);

export function PromptDetail({ item }: DetailProps<"prompt">) {
  const p = item.payload, id = useId();
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(p.variables.map((v) => [v.name, v.default ?? ""])));
  const filled = useMemo(() => fillPrompt(p.text, values), [p.text, values]);
  return (
    <DetailShell kind="prompt" title={item.title} summary={item.summary} label="Prompt">
      {p.placeholder ? (
        <p data-testid="prompt-placeholder" className="text-sm text-muted-foreground">This prompt is a placeholder, so there is no text to copy.</p>
      ) : (
        <>
          <Section title="Prompt" testId="prompt-text-section" action={<div className="flex flex-wrap justify-end gap-2">
            {p.variables.length > 0 && <CopyButton text={filled} label="Copy prompt with variables filled" testId="prompt-copy-filled">Copy filled</CopyButton>}
            <CopyButton text={p.text} label="Copy prompt" testId="prompt-copy">Copy prompt</CopyButton>
          </div>}>
            <pre data-testid="prompt-text" className="max-h-[60vh] overflow-auto whitespace-pre-wrap rounded-card bg-surface p-4 font-mono text-sm text-foreground">{highlight(p.text)}</pre>
          </Section>
          {p.variables.length > 0 && (
            <Section title="Variables" testId="prompt-variables">
              <div className="grid gap-3 sm:grid-cols-2">
                {p.variables.map((v) => (
                  <Field key={v.name} label={`{{${v.name}}}${v.description ? ` ${v.description}` : ""}`} id={`${id}-${v.name}`} data-testid={`prompt-var-input-${v.name}`} value={values[v.name] ?? ""} placeholder={v.default ?? v.name} onChange={(e) => setValues((s) => ({ ...s, [v.name]: e.target.value }))} className="w-full" />
                ))}
              </div>
            </Section>
          )}
        </>
      )}
      <MetaList testId="prompt-meta" rows={[["Model", p.targetModel], ["Catalog", p.catalogRef], ["Length", p.placeholder ? null : `${p.text.length.toLocaleString("en-US")} characters`]]} />
      {p.result && <Section title="Result" testId="prompt-result"><MediaImage media={p.result} alt={`${item.title} result`} className="max-w-xl" /></Section>}
    </DetailShell>
  );
}

export function PromptSheet({ item, screenWidth }: SheetProps<"prompt">) {
  const p = item.payload, detail = sheetDetail(screenWidth);
  return (
    <SheetShell kind="prompt" title={item.title} detail={detail}>
      {p.placeholder ? (detail !== "tiny" && <p data-testid="prompt-placeholder" className="text-xs text-muted-foreground">Placeholder prompt; no text.</p>) : (
        <>
          {detail !== "tiny" && <pre data-panel-scroll={detail === "full" || undefined} className={cn("min-h-0 flex-1 whitespace-pre-wrap font-mono text-xs text-gray-300", detail === "full" ? "touch-pan-y overflow-auto overscroll-contain" : "overflow-hidden")}>{highlight(detail === "full" ? p.text : p.text.slice(0, 240))}</pre>}
          {detail === "full" && <CopyButton text={p.text} label="Copy prompt" testId="prompt-sheet-copy">Copy prompt</CopyButton>}
        </>
      )}
    </SheetShell>
  );
}
