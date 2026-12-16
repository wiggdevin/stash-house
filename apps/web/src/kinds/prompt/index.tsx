"use client";
import { Fragment, useId, useMemo, useState, type ReactNode } from "react";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { CardShell, CopyButton, DetailShell, MediaImage, MetaList, PosterTile, Section, SheetShell, TextTile } from "../shared/ui";
import { sheetDetail } from "../shared/view";

const VAR_RE = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

/** Text with {{variables}} highlighted. */
export function highlight(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(VAR_RE)) {
    const i = m.index ?? 0;
    if (i > last) out.push(<Fragment key={`t${last}`}>{text.slice(last, i)}</Fragment>);
    out.push(
      <mark key={`v${i}`} data-testid="prompt-var" className="rounded-xs bg-brand/25 px-0.5 text-white">
        {m[0]}
      </mark>,
    );
    last = i + m[0].length;
  }
  if (last < text.length) out.push(<Fragment key={`t${last}`}>{text.slice(last)}</Fragment>);
  return out;
}

export function fillPrompt(text: string, values: Record<string, string>): string {
  return text.replace(VAR_RE, (whole, name: string) => (Object.hasOwn(values, name) && values[name] ? values[name] : whole));
}

export function PromptCard({ summary, size, inView }: CardProps) {
  if (!summary.cover) {
    return (
      <CardShell summary={summary}>
        <TextTile summary={summary} size={size} label="Prompt" meta={summary.source}>
          {summary.summary && size !== "small" ? (
            <p className="line-clamp-4 font-mono text-xs text-gray-300">{summary.summary}</p>
          ) : null}
        </TextTile>
      </CardShell>
    );
  }
  return (
    <CardShell summary={summary}>
      <PosterTile summary={summary} inView={inView} chip="Prompt" playable="none" />
    </CardShell>
  );
}

function PlaceholderState() {
  return (
    <p data-testid="prompt-placeholder" className="rounded-grid bg-gray-900 p-6 text-sm text-muted-foreground">
      This prompt is a placeholder in the source data. There is no prompt text to copy.
    </p>
  );
}

export function PromptDetail({ item }: DetailProps<"prompt">) {
  const p = item.payload;
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(p.variables.map((v) => [v.name, v.default ?? ""])),
  );
  const filled = useMemo(() => fillPrompt(p.text, values), [p.text, values]);
  const id = useId();
  return (
    <DetailShell kind="prompt" title={item.title} summary={item.summary} label="Prompt">
      {p.placeholder ? (
        <PlaceholderState />
      ) : (
        <>
          <Section title="Prompt" testId="prompt-text-section">
            <div className="flex flex-wrap gap-2">
              <CopyButton text={p.text} label="Copy prompt" testId="prompt-copy">Copy prompt</CopyButton>
              {p.variables.length > 0 ? (
                <CopyButton text={filled} label="Copy prompt with variables filled" testId="prompt-copy-filled">Copy filled</CopyButton>
              ) : null}
            </div>
            <pre data-testid="prompt-text" className="max-h-[60vh] overflow-auto whitespace-pre-wrap rounded-grid bg-gray-900 p-4 font-mono text-sm text-gray-300">
              {highlight(p.text)}
            </pre>
          </Section>
          {p.variables.length > 0 ? (
            <Section title="Variables" testId="prompt-variables">
              <div className="grid gap-3 sm:grid-cols-2">
                {p.variables.map((v) => (
                  <label key={v.name} htmlFor={`${id}-${v.name}`} className="block space-y-1 text-xs text-muted-foreground">
                    <span className="font-mono text-white">{`{{${v.name}}}`}</span>
                    {v.description ? <span className="ml-2">{v.description}</span> : null}
                    <input
                      id={`${id}-${v.name}`}
                      data-testid={`prompt-var-input-${v.name}`}
                      value={values[v.name] ?? ""}
                      placeholder={v.default ?? v.name}
                      onChange={(e) => setValues((s) => ({ ...s, [v.name]: e.target.value }))}
                      className="block h-9 w-full rounded-md border border-input bg-gray-950 px-3 text-sm text-white"
                    />
                  </label>
                ))}
              </div>
            </Section>
          ) : null}
        </>
      )}
      <MetaList testId="prompt-meta" rows={[["Model", p.targetModel], ["Catalog", p.catalogRef], ["Length", p.placeholder ? null : `${p.text.length.toLocaleString("en-US")} characters`]]} />
      {p.result ? (
        <Section title="Result" testId="prompt-result">
          <MediaImage media={p.result} alt={`${item.title} result`} className="max-w-xl" />
        </Section>
      ) : null}
    </DetailShell>
  );
}

/** Sheet: excerpt with variables highlighted and a copy button. No view keys. */
export function PromptSheet({ item, screenWidth }: SheetProps<"prompt">) {
  const p = item.payload;
  const detail = sheetDetail(screenWidth);
  return (
    <SheetShell kind="prompt" title={item.title} detail={detail}>
      {p.placeholder ? (
        detail === "tiny" ? null : <p data-testid="prompt-placeholder" className="text-xs text-muted-foreground">Placeholder prompt; no text.</p>
      ) : (
        <>
          {detail !== "tiny" ? (
            <pre className="min-h-0 flex-1 overflow-hidden whitespace-pre-wrap font-mono text-xs text-gray-300">
              {highlight(detail === "full" ? p.text : p.text.slice(0, 240))}
            </pre>
          ) : null}
          {detail === "full" ? <CopyButton text={p.text} label="Copy prompt" testId="prompt-sheet-copy" /> : null}
        </>
      )}
    </SheetShell>
  );
}
