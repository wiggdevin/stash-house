"use client";
/**
 * Edit the selected element (Maker-D): its text, a link's target, an image's alt text. One Apply = one new version.
 * Cmd/Ctrl+Enter applies; Escape drops the selection (the editor returns focus to its host).
 */
import type { SiteEdit } from "@stash/schema";
import { Check, Loader2 } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { cn } from "@/lib/cn";
import { tagLabel, type SiteSelection } from "./outline";

const field =
  "w-full rounded-[10px] border border-gray-800 bg-black/40 px-3 py-2 text-[15px] leading-[22px] text-white outline-none transition-colors duration-over placeholder:text-muted-foreground focus:border-white/40";

export function Inspector({
  selection,
  page,
  busy,
  onApply,
  onClear,
}: {
  selection: SiteSelection;
  page: string;
  busy: boolean;
  onApply: (edits: SiteEdit[]) => void;
  onClear: () => void;
}) {
  const id = useId();
  const [text, setText] = useState(selection.text ?? "");
  const [href, setHref] = useState(selection.href ?? "");
  const [alt, setAlt] = useState(selection.alt ?? "");
  useEffect(() => {
    setText(selection.text ?? "");
    setHref(selection.href ?? "");
    setAlt(selection.alt ?? "");
  }, [selection]);

  const edits: SiteEdit[] = [];
  if (selection.editable && text !== (selection.text ?? "")) edits.push({ op: "text", page, stashId: selection.stashId, text });
  if (selection.tag === "a" && href.trim() !== (selection.href ?? "")) edits.push({ op: "attr", page, stashId: selection.stashId, name: "href", value: href.trim() });
  if (selection.tag === "img" && alt !== (selection.alt ?? "")) edits.push({ op: "attr", page, stashId: selection.stashId, name: "alt", value: alt });
  const canApply = edits.length > 0 && !busy;
  const apply = () => canApply && onApply(edits);
  const keys = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      apply();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClear();
    }
  };
  const nothing = !selection.editable && selection.tag !== "a" && selection.tag !== "img";

  return (
    <section aria-labelledby={`${id}-h`} className="flex flex-col gap-3" data-testid="site-inspector" onKeyDown={keys}>
      <div className="flex items-center justify-between gap-2">
        <h3 id={`${id}-h`} className="text-[15px] leading-5 font-medium text-white">
          {tagLabel(selection.tag)}
        </h3>
        <button type="button" onClick={onClear} className="rounded-full px-2.5 py-1 text-[13px] text-gray-400 transition-colors duration-over hover:bg-white/10 hover:text-white" data-testid="site-inspector-clear">
          Done
        </button>
      </div>
      {selection.editable ? (
        <label className="flex flex-col gap-1.5">
          <span className="text-[13px] leading-4 text-gray-400">Text</span>
          <textarea
            autoFocus
            rows={Math.min(8, Math.max(2, Math.ceil(text.length / 38)))}
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={5000}
            className={cn(field, "resize-y")}
            data-testid="site-inspector-text"
          />
        </label>
      ) : null}
      {selection.tag === "a" ? (
        <label className="flex flex-col gap-1.5">
          <span className="text-[13px] leading-4 text-gray-400">Link to a page name, #section, or https:// address</span>
          <input value={href} onChange={(e) => setHref(e.target.value)} maxLength={2048} className={field} data-testid="site-inspector-href" spellCheck={false} />
        </label>
      ) : null}
      {selection.tag === "img" ? (
        <label className="flex flex-col gap-1.5">
          <span className="text-[13px] leading-4 text-gray-400">Alt text (what the image shows)</span>
          <input value={alt} onChange={(e) => setAlt(e.target.value)} maxLength={2048} className={field} data-testid="site-inspector-alt" />
        </label>
      ) : null}
      {nothing ? (
        <p className="text-[14px] leading-5 text-gray-400">
          {(selection.text?.length ?? 0) >= 5000 ? "This text is longer than 5,000 characters, so it cannot be edited here." : "This block holds other elements. Pick a line of text inside it to change it."}
        </p>
      ) : (
        <div className="flex items-center justify-between gap-3">
          <span className="text-[12px] text-muted-foreground">
            <kbd className="font-sans">⌘</kbd> Enter to apply
          </span>
          <button
            type="button"
            onClick={apply}
            disabled={!canApply}
            className="inline-flex h-9 items-center gap-1.5 rounded-full bg-white px-4 text-[14px] font-medium text-black transition-colors duration-over hover:bg-gray-200 disabled:bg-gray-800 disabled:text-muted-foreground"
            data-testid="site-inspector-apply"
          >
            {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Check className="size-4" aria-hidden />}
            Apply
          </button>
        </div>
      )}
    </section>
  );
}
