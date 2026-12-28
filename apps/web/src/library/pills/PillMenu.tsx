"use client";
import { appPath, ITEM_KINDS, type ItemKind, type Pill } from "@stash/schema";
import { ArrowLeft, ArrowRight, Check, Eye, EyeOff, Pencil, Plus, Trash2, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { KIND_RENDERERS } from "@/kinds/registry";
import { cn } from "@/lib/cn";
import { Button, Field, FilterChip, IconButton, Row, SectionHeader } from "@/ui";
import { usePillMutations } from "./use-pills";

export function PillMenu({ pills, focus, onDone }: { pills: Pill[]; focus: string | null; onDone: () => void }) {
  const [view, setView] = useState<"manage" | "new" | "back">("manage"), [error, setError] = useState<Error | null>(null);
  const [last, setLast] = useState<Last>();
  const sorted = [...pills].sort((a, b) => (a.position < b.position ? -1 : 1));
  if (view === "new") return <NewPill onCancel={() => setView("back")} onDone={onDone} />;
  return (
    <div>
      <Row autoFocus={view === "back"} data-testid="pill-new" onClick={() => setView("new")}><Plus aria-hidden className="size-4" />New filter</Row>
      <ul aria-label="Pills" className="mt-1.5 max-h-[min(420px,60vh)] overflow-y-auto border-t border-border pt-1.5">
        {sorted.map((p, i) => <PillRowItem key={p.id} pill={p} prev={sorted[i - 1]} next={sorted[i + 1]} focused={view === "manage" && focus === p.id} last={last?.pillId === p.id ? last.kind : undefined} onAction={kind => setLast({ pillId: p.id, kind })} onResult={setError} />)}
      </ul>
      {error && <p role="alert" className="px-3 py-1.5 text-xs text-destructive">{error.message}</p>}
    </div>
  );
}

type Action = "rename" | "left" | "right" | "hide" | "delete";
type Last = { pillId: string; kind: Action };

function PillRowItem({ pill, prev, next, focused, last, onAction, onResult }: { pill: Pill; prev?: Pill; next?: Pill; focused: boolean; last?: Action; onAction: (kind: Action) => void; onResult: (e: Error | null) => void }) {
  const m = usePillMutations(), report = { onSuccess: () => onResult(null), onError: (e: Error) => onResult(e) };
  const [editing, setEditing] = useState(false), [label, setLabel] = useState(pill.label), ref = useRef<HTMLLIElement>(null);
  useEffect(() => { if (focused) ref.current?.querySelector<HTMLElement>("button")?.focus(); }, [focused]);
  // Reordering or disabling the pressed button drops focus. Put it back in this row.
  useEffect(() => {
    if (!last || editing) return;
    const row = ref.current, pressed = row?.querySelector<HTMLButtonElement>(`[data-testid="pill-${last}-${pill.slug}"]`);
    const at = document.activeElement;
    if (at && at !== document.body && at !== pressed) return;
    (pressed?.disabled ? row?.querySelector<HTMLElement>("button:enabled") : pressed)?.focus();
  });
  const busy = m.update.isPending || m.remove.isPending;
  const action = (kind: Action, name: string, off = false) => ({
    label: name, "data-testid": `pill-${kind}-${pill.slug}`, busy: busy && last === kind, disabled: off || (busy && last !== kind),
  });
  const update = (kind: Action, patch: Parameters<typeof m.update.mutate>[0]["patch"]) => {
    onAction(kind);
    m.update.mutate({ id: pill.id, patch }, report);
  };
  const stopEditing = () => { onAction("rename"); setEditing(false); };
  const save = (e: FormEvent) => {
    e.preventDefault();
    const t = label.trim();
    if (t && t !== pill.label) update("rename", { label: t });
    stopEditing();
  };
  const remove = () => {
    onAction("delete");
    m.remove.mutate(pill.id, { ...report, onSuccess: () => {
      onResult(null);
      const row = ref.current, near = row?.nextElementSibling ?? row?.previousElementSibling;
      if (row?.contains(document.activeElement)) near?.querySelector<HTMLElement>("button:enabled")?.focus();
    } });
  };
  return (
    <li ref={ref} data-testid={`pill-manage-${pill.slug}`} className={cn("flex min-h-row flex-wrap items-center rounded-row pr-1 pl-3", focused && "bg-white/10")}>
      {editing ? (
        <form onSubmit={save} className="flex min-w-0 flex-1 items-center gap-1 [&_label]:sr-only [&>div]:flex-1">
          <Field autoFocus data-escape-local data-testid={`pill-rename-input-${pill.slug}`} label={`New name for ${pill.label}`} value={label} maxLength={40} onChange={(e) => setLabel(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setLabel(pill.label); stopEditing(); } }} />
          <IconButton type="submit" label="Save name" icon={Check} data-testid={`pill-rename-save-${pill.slug}`} />
        </form>
      ) : (
        <>
          <span className={cn("max-w-full flex-auto truncate py-1 text-sm2 sm:w-0", pill.hidden ? "text-muted-foreground" : "text-foreground")}>{pill.label}</span>
          <span className="ml-auto flex">
            <IconButton {...action("rename", `Rename ${pill.label}`)} icon={Pencil} onClick={() => { setLabel(pill.label); setEditing(true); }} />
            <IconButton {...action("left", `Move ${pill.label} left`, !prev)} icon={ArrowLeft} onClick={() => prev && update("left", { after: prev.id })} />
            <IconButton {...action("right", `Move ${pill.label} right`, !next)} icon={ArrowRight} onClick={() => next && update("right", { before: next.id })} />
            <IconButton {...action("hide", `${pill.hidden ? "Show" : "Hide"} ${pill.label}`, pill.slug === "all")} icon={pill.hidden ? EyeOff : Eye} onClick={() => update("hide", { hidden: !pill.hidden })} />
            {pill.source === "saved" && <IconButton {...action("delete", `Delete ${pill.label}`)} icon={Trash2} onClick={remove} />}
          </span>
        </>
      )}
    </li>
  );
}

function NewPill({ onCancel, onDone }: { onCancel: () => void; onDone: () => void }) {
  const router = useRouter(), { create } = usePillMutations();
  const [label, setLabel] = useState(""), [q, setQ] = useState(""), [kinds, setKinds] = useState<ItemKind[]>([]);
  const ready = label.trim().length > 0 && (kinds.length > 0 || q.trim().length > 0);
  const submit = (e: FormEvent) => {
    e.preventDefault(); if (!ready || create.isPending) return;
    create.mutate({ label: label.trim(), filter: { ...(kinds.length ? { kinds } : {}), ...(q.trim() ? { q: q.trim() } : {}) } }, { onSuccess: (pill) => { onDone(); router.push(appPath(`/?tab=${encodeURIComponent(pill.slug)}`), { scroll: false }); } });
  };
  return (
    <form onSubmit={submit} aria-label="New filter" className="grid gap-stack p-2" data-testid="pill-new-form">
      <SectionHeader action={<IconButton label="Back to filters" icon={X} data-testid="pill-new-cancel" onClick={onCancel} />}>New filter</SectionHeader>
      <Field autoFocus label="Filter name" data-testid="pill-new-label" maxLength={40} value={label} onChange={(e) => setLabel(e.target.value)} />
      <Field label="Search words (optional)" data-testid="pill-new-q" maxLength={200} value={q} onChange={(e) => setQ(e.target.value)} />
      <fieldset className="flex flex-wrap gap-1.5">
        <legend className="mb-2 text-sm text-muted-foreground">Kinds</legend>
        {ITEM_KINDS.map((k) => {
          const on = kinds.includes(k);
          return <FilterChip key={k} selected={on} data-testid={`pill-new-kind-${k}`} onClick={() => setKinds((ks) => (on ? ks.filter((x) => x !== k) : [...ks, k]))}>{KIND_RENDERERS[k].label}</FilterChip>;
        })}
      </fieldset>
      {create.error && <p role="alert" className="text-xs text-destructive">{create.error.message}</p>}
      <Button type="submit" size="lg" data-testid="pill-new-save" disabled={!ready} busy={create.isPending}>Save filter</Button>
    </form>
  );
}
