"use client";
import type { SiteEdit } from "@stash/schema";
import { useEffect, useId, useState } from "react";
import { Button, Field, SectionHeader, Tooltip } from "@/ui";
import { tagLabel, type SiteSelection } from "./outline";

export function Inspector({ selection, page, busy, applying = false, onApply, onClear }: { selection: SiteSelection; page: string; busy: boolean; applying?: boolean; onApply: (edits: SiteEdit[]) => void; onClear: () => void }) {
  const id = useId(), [text, setText] = useState(selection.text ?? ""), [href, setHref] = useState(selection.href ?? ""), [alt, setAlt] = useState(selection.alt ?? "");
  useEffect(() => { setText(selection.text ?? ""); setHref(selection.href ?? ""); setAlt(selection.alt ?? ""); }, [selection]);
  const edits: SiteEdit[] = [
    ...(selection.editable && text !== (selection.text ?? "") ? [{ op: "text" as const, page, stashId: selection.stashId, text }] : []),
    ...(selection.tag === "a" && href.trim() !== (selection.href ?? "") ? [{ op: "attr" as const, page, stashId: selection.stashId, name: "href" as const, value: href.trim() }] : []),
    ...(selection.tag === "img" && alt !== (selection.alt ?? "") ? [{ op: "attr" as const, page, stashId: selection.stashId, name: "alt" as const, value: alt }] : []),
  ];
  const canApply = edits.length > 0 && !busy, apply = () => canApply && onApply(edits);
  const nothing = !selection.editable && selection.tag !== "a" && selection.tag !== "img";
  return (
    <section aria-labelledby={`${id}-h`} className="flex flex-col gap-stack" data-testid="site-inspector" onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); apply(); } else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClear(); } }}>
      <SectionHeader action={<Button variant="quiet" size="sm" onClick={onClear} data-testid="site-inspector-clear">Done</Button>}><span id={`${id}-h`}>{tagLabel(selection.tag)}</span></SectionHeader>
      {selection.editable && <Field as="textarea" label="Text" autoFocus rows={Math.min(8, Math.max(2, Math.ceil(text.length / 38)))} value={text} onChange={(e) => setText(e.target.value)} maxLength={5000} className="resize-y" data-testid="site-inspector-text" />}
      {selection.tag === "a" && <Field label="Link" placeholder="page, #section or https://" value={href} onChange={(e) => setHref(e.target.value)} maxLength={2048} data-testid="site-inspector-href" spellCheck={false} />}
      {selection.tag === "img" && <Field label="Alt text" value={alt} onChange={(e) => setAlt(e.target.value)} maxLength={2048} data-testid="site-inspector-alt" />}
      {nothing ? (
        <p className="text-sm text-muted-foreground">{(selection.text?.length ?? 0) >= 5000 ? "Text longer than 5,000 characters cannot be edited here." : "Pick a line of text inside this block to change it."}</p>
      ) : (
        <Tooltip label="Apply" shortcut="Meta+Enter">
          <Button size="sm" onClick={apply} busy={applying} disabled={!canApply && !applying} aria-keyshortcuts="Meta+Enter Control+Enter" className="self-end" data-testid="site-inspector-apply">Apply</Button>
        </Tooltip>
      )}
    </section>
  );
}
