"use client";
import { appPath } from "@stash/schema";
/**
 * Create and manage pills (Maker-B). Panel after the Create panel in DESIGN.md: #151515, p6, r16, rows 34px p6x10
 * r10. "New filter" saves a label + kinds + search words as a pill; each row can be renamed, moved, hidden or (saved
 * filters only) deleted. Built-ins (All and one per kind) are renamable and hideable, never deletable; All stays shown.
 */
import { ArrowLeft, ArrowRight, Check, Eye, EyeOff, Pencil, Plus, Trash2, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ITEM_KINDS, type ItemKind, type Pill } from "@stash/schema";
import { KIND_RENDERERS } from "@/kinds/registry";
import { cn } from "@/lib/cn";
import { menuRow } from "./pill-style";
import { usePillMutations } from "./use-pills";

const iconBtn =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-[#a3a3a3] outline-none transition-colors duration-100 hover:bg-white/[.08] hover:text-white focus-visible:ring-2 focus-visible:ring-gray-400 disabled:pointer-events-none disabled:opacity-30";

export function PillMenu({ pills, focus, onDone }: { pills: Pill[]; focus: string | null; onDone: () => void }) {
  const [view, setView] = useState<"manage" | "new">("manage");
  // Each row runs its own mutations; they report here so the panel shows the newest failure (audit 2026-12-15).
  const [error, setError] = useState<Error | null>(null);
  const sorted = [...pills].sort((a, b) => (a.position < b.position ? -1 : 1));
  return view === "new" ? (
    <NewPill onCancel={() => setView("manage")} onDone={onDone} />
  ) : (
    <div>
      <button type="button" data-testid="pill-new" className={menuRow} onClick={() => setView("new")}>
        <Plus aria-hidden className="size-4" /> New filter
      </button>
      <div className="my-1.5 h-px bg-white/[.07]" />
      <ul aria-label="Pills" className="max-h-[min(420px,60vh)] overflow-y-auto">
        {sorted.map((p, i) => (
          <PillRowItem key={p.id} pill={p} prev={sorted[i - 1]} next={sorted[i + 1]} focused={focus === p.id} onResult={setError} />
        ))}
      </ul>
      {error && (
        <p role="alert" className="px-2.5 pt-1.5 text-[13px] text-red-300">
          {error.message}
        </p>
      )}
    </div>
  );
}

function PillRowItem({ pill, prev, next, focused, onResult }: { pill: Pill; prev?: Pill; next?: Pill; focused: boolean; onResult: (e: Error | null) => void }) {
  const m = usePillMutations();
  const report = { onSuccess: () => onResult(null), onError: (e: Error) => onResult(e) };
  const [editing, setEditing] = useState(false);
  const [label, setLabel] = useState(pill.label);
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (focused) ref.current?.querySelector<HTMLElement>("button")?.focus();
  }, [focused]);
  const busy = m.update.isPending || m.remove.isPending;
  const save = (e: FormEvent) => {
    e.preventDefault();
    const t = label.trim();
    if (t && t !== pill.label) m.update.mutate({ id: pill.id, patch: { label: t } }, report);
    setEditing(false);
  };
  return (
    <li ref={ref} data-testid={`pill-manage-${pill.slug}`} className={cn("flex h-[34px] items-center gap-1 rounded-[10px] pr-1 pl-2.5", focused && "bg-white/[.06]")}>
      {editing ? (
        <form onSubmit={save} className="flex min-w-0 flex-1 items-center gap-1">
          <input
            autoFocus
            data-escape-local
            data-testid={`pill-rename-input-${pill.slug}`}
            aria-label={`New name for ${pill.label}`}
            value={label}
            maxLength={40}
            onChange={(e) => setLabel(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") (e.stopPropagation(), setEditing(false), setLabel(pill.label));
            }}
            className="h-7 min-w-0 flex-1 rounded-lg bg-white/[.06] px-2 text-[15px] text-white outline-none focus:ring-1 focus:ring-white/25"
          />
          <button type="submit" aria-label="Save name" data-testid={`pill-rename-save-${pill.slug}`} className={iconBtn}>
            <Check aria-hidden className="size-4" />
          </button>
        </form>
      ) : (
        <>
          <span className={cn("min-w-0 flex-1 truncate text-[15px]", pill.hidden ? "text-[#737373]" : "text-[#fdfdfd]")}>
            {pill.label}
            {pill.source === "saved" && <span className="ml-1.5 text-[12px] text-[#737373]">saved</span>}
          </span>
          <button type="button" aria-label={`Rename ${pill.label}`} data-testid={`pill-rename-${pill.slug}`} className={iconBtn} onClick={() => setEditing(true)}>
            <Pencil aria-hidden className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label={`Move ${pill.label} left`}
            data-testid={`pill-left-${pill.slug}`}
            disabled={!prev || busy}
            className={iconBtn}
            onClick={() => prev && m.update.mutate({ id: pill.id, patch: { after: prev.id } }, report)}
          >
            <ArrowLeft aria-hidden className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label={`Move ${pill.label} right`}
            data-testid={`pill-right-${pill.slug}`}
            disabled={!next || busy}
            className={iconBtn}
            onClick={() => next && m.update.mutate({ id: pill.id, patch: { before: next.id } }, report)}
          >
            <ArrowRight aria-hidden className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label={pill.hidden ? `Show ${pill.label}` : `Hide ${pill.label}`}
            aria-pressed={pill.hidden}
            data-testid={`pill-hide-${pill.slug}`}
            disabled={pill.slug === "all" || busy}
            className={iconBtn}
            onClick={() => m.update.mutate({ id: pill.id, patch: { hidden: !pill.hidden } }, report)}
          >
            {pill.hidden ? <EyeOff aria-hidden className="size-3.5" /> : <Eye aria-hidden className="size-3.5" />}
          </button>
          {pill.source === "saved" && (
            <button type="button" aria-label={`Delete ${pill.label}`} data-testid={`pill-delete-${pill.slug}`} disabled={busy} className={iconBtn} onClick={() => m.remove.mutate(pill.id, report)}>
              <Trash2 aria-hidden className="size-3.5" />
            </button>
          )}
        </>
      )}
    </li>
  );
}

function NewPill({ onCancel, onDone }: { onCancel: () => void; onDone: () => void }) {
  const router = useRouter();
  const { create } = usePillMutations();
  const [label, setLabel] = useState("");
  const [q, setQ] = useState("");
  const [kinds, setKinds] = useState<ItemKind[]>([]);
  const ready = label.trim().length > 0 && (kinds.length > 0 || q.trim().length > 0);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    const filter = { ...(kinds.length ? { kinds } : {}), ...(q.trim() ? { q: q.trim() } : {}) };
    create.mutate(
      { label: label.trim(), filter },
      {
        onSuccess: (pill) => {
          onDone();
          router.push(appPath(`/?tab=${encodeURIComponent(pill.slug)}`), { scroll: false });
        },
      },
    );
  };
  const field = "h-[38px] w-full rounded-[10px] bg-white/[.06] px-3 text-[15px] text-white placeholder:text-[#737373] outline-none focus:ring-1 focus:ring-white/25";
  return (
    <form onSubmit={submit} aria-label="New filter" className="flex flex-col gap-2 p-1.5" data-testid="pill-new-form">
      <div className="flex items-center justify-between">
        <h2 className="text-[16px] leading-[22px] font-medium text-white">New filter</h2>
        <button type="button" aria-label="Back to filters" data-testid="pill-new-cancel" className={iconBtn} onClick={onCancel}>
          <X aria-hidden className="size-4" />
        </button>
      </div>
      <input autoFocus aria-label="Filter name" data-testid="pill-new-label" placeholder="Name" maxLength={40} value={label} onChange={(e) => setLabel(e.target.value)} className={field} />
      <input aria-label="Search words (optional)" data-testid="pill-new-q" placeholder="Search words (optional)" maxLength={200} value={q} onChange={(e) => setQ(e.target.value)} className={field} />
      <fieldset className="flex flex-wrap gap-1.5">
        <legend className="mb-1.5 text-[13px] text-[#a3a3a3]">Kinds</legend>
        {ITEM_KINDS.map((k) => {
          const on = kinds.includes(k);
          return (
            <button
              key={k}
              type="button"
              aria-pressed={on}
              data-testid={`pill-new-kind-${k}`}
              onClick={() => setKinds((ks) => (on ? ks.filter((x) => x !== k) : [...ks, k]))}
              className={cn(
                "h-7 rounded-full px-3 text-[13px] font-medium transition-colors duration-150",
                on ? "bg-[#fdfdfd] text-[#0e0e0e]" : "border border-[#2f2f2f] text-[#d4d4d4] hover:border-[#4f4f4f]",
              )}
            >
              {KIND_RENDERERS[k].label}
            </button>
          );
        })}
      </fieldset>
      {create.error && (
        <p role="alert" className="text-[13px] text-red-300">
          {create.error.message}
        </p>
      )}
      <button
        type="submit"
        data-testid="pill-new-save"
        disabled={!ready || create.isPending}
        className="mt-1 h-[42px] rounded-full bg-[#fdfdfd] text-[15px] font-medium text-[#0e0e0e] transition-opacity duration-150 disabled:opacity-40"
      >
        {create.isPending ? "Saving…" : "Save filter"}
      </button>
    </form>
  );
}
