"use client";
import { tabClass } from "@/tray/style";
import { cn } from "@/lib/cn";
import { useEffect, useRef, useState, type InputHTMLAttributes, type ReactNode } from "react";

const ROW = "flex min-h-8 min-w-0 items-center gap-2 text-[13px] leading-4";
const INPUT = "h-8 max-sm:h-11 pointer-coarse:h-11 min-w-0 flex-1 rounded-[10px] bg-gray-900 px-2 text-[13px] text-foreground outline-none transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] focus-visible:ring-2 focus-visible:ring-gray-400 disabled:opacity-40";
const HEX = /^#([0-9a-f]{6}|[0-9a-f]{8})$/i;
const fmt = (v: number) => String(Math.round(v * 100) / 100);

function Row({ label, htmlFor, tight, note, children }: { label: string; htmlFor?: string; tight?: boolean; note?: ReactNode; children: ReactNode }) {
  return (
    <div className={note ? ROW + " flex-wrap" : ROW}>
      <label htmlFor={htmlFor} className={(tight ? "w-4" : "w-16") + " shrink-0 text-muted-foreground"}>{label}</label>
      {children}
      {note || null}
    </div>
  );
}

export function Section({ title, children, testid }: { title: string; children: ReactNode; testid?: string }) {
  return (
    <section data-testid={testid} aria-label={title} className="flex flex-col gap-1 border-t border-white/[.06] px-3 py-3 first:border-t-0">
      <h3 className="pb-1 text-xs font-medium text-white">{title}</h3>
      {children}
    </section>
  );
}

function useDraft(value: string) {
  const [draft, setDraft] = useState(value);
  const [conflict, setConflict] = useState(false);
  const base = useRef(value);
  useEffect(() => {
    if (draft !== base.current) return;
    base.current = value;
    setDraft(value);
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps -- only a new doc value re-syncs
  const settle = (v: string) => { base.current = v; setDraft(v); setConflict(false); };
  return { draft, setDraft, conflict, setConflict, settle, untouched: () => draft === base.current, theirs: () => draft !== base.current && value !== base.current };
}

function DraftInput({ id, label, value, tight, className, onCommitDraft, ...rest }: {
  id: string; label: string; value: string; tight?: boolean;
  onCommitDraft: (draft: string, f: ReturnType<typeof useDraft>, replace: boolean) => void;
} & Omit<InputHTMLAttributes<HTMLInputElement>, "id" | "value" | "onChange" | "onBlur" | "onKeyDown">) {
  const f = useDraft(value);
  return (
    <Row label={label} htmlFor={id} tight={tight} note={f.conflict && <p id={`${id}-conflict`} data-testid={`${id}-conflict`} role="status" className="basis-full text-xs leading-4 text-muted-foreground">Changed by someone else. Enter replaces theirs, Escape takes theirs.</p>}>
      <input
        {...rest} id={id} data-testid={id} value={f.draft} aria-describedby={f.conflict ? `${id}-conflict` : undefined}
        onChange={(e) => f.setDraft(e.target.value)} onBlur={() => onCommitDraft(f.draft, f, false)}
        onKeyDown={(e) => {
          if (e.key === "Enter") onCommitDraft(f.draft, f, true);
          else if (e.key === "Escape" && (f.conflict || f.draft !== value)) { e.preventDefault(); f.settle(value); }
        }}
        className={cn(INPUT, className)}
      />
    </Row>
  );
}

export function NumField(p: { id: string; label: string; value: number; min: number; max: number; step?: number; disabled?: boolean; tight?: boolean; onCommit: (v: number) => void }) {
  const str = fmt(p.value);
  return (
    <DraftInput
      id={p.id} label={p.label} value={str} tight={p.tight} type="number" inputMode="decimal"
      min={p.min} max={p.max} step={p.step ?? 1} disabled={p.disabled} className="tabular-nums"
      onCommitDraft={(draft, f, replace) => {
        const v = Number(draft);
        if (draft.trim() === "" || !Number.isFinite(v) || f.untouched()) return f.settle(str);
        if (!replace && f.theirs()) return f.setConflict(true);
        const c = Math.min(p.max, Math.max(p.min, v));
        f.settle(fmt(c));
        if (c !== p.value) p.onCommit(c);
      }}
    />
  );
}

export function TextField(p: { id: string; label: string; value: string; max: number; disabled?: boolean; placeholder?: string; onCommit: (v: string) => void }) {
  return (
    <DraftInput
      id={p.id} label={p.label} value={p.value} maxLength={p.max} placeholder={p.placeholder} disabled={p.disabled}
      onCommitDraft={(draft, f, replace) => {
        if (f.untouched()) return f.settle(p.value);
        if (!replace && f.theirs()) return f.setConflict(true);
        const v = draft.trim().slice(0, p.max);
        f.settle(v);
        if (v !== p.value) p.onCommit(v);
      }}
    />
  );
}

export function ColorField(p: { id: string; label: string; value: string | null; disabled?: boolean; allowNone?: boolean; onCommit: (v: string | null) => void }) {
  const [draft, setDraft] = useState(p.value ?? "");
  useEffect(() => setDraft(p.value ?? ""), [p.value]);
  const commit = (raw: string) => {
    const v = raw.trim().toLowerCase(), hex = v.startsWith("#") ? v : `#${v}`;
    if (v === "" && p.allowNone) return p.value !== null && p.onCommit(null);
    if (!HEX.test(hex)) return setDraft(p.value ?? "");
    if (hex !== p.value) p.onCommit(hex);
  };
  return (
    <Row label={p.label} htmlFor={p.id}>
      <input
        type="color" data-testid={`${p.id}-well`} aria-label={`${p.label} colour`} disabled={p.disabled} value={(p.value ?? "#000000").slice(0, 7)}
        onChange={(e) => commit(e.target.value + ((p.value?.length ?? 0) === 9 ? p.value!.slice(7) : ""))}
        className="size-8 max-sm:size-11 pointer-coarse:size-11 focus-visible:ring-2 focus-visible:ring-gray-400 shrink-0 cursor-pointer rounded-[10px] border border-gray-800 bg-transparent p-0.5 disabled:opacity-40"
      />
      <input
        id={p.id} data-testid={p.id} value={draft} placeholder={p.allowNone ? "None" : "#RRGGBB"} spellCheck={false} disabled={p.disabled}
        onChange={(e) => setDraft(e.target.value)} onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit((e.target as HTMLInputElement).value);
          else if (e.key === "Escape" && draft !== (p.value ?? "")) { e.preventDefault(); setDraft(p.value ?? ""); }
        }}
        className={INPUT + " font-mono"}
      />
    </Row>
  );
}

export function SelectField<T extends string>(p: { id: string; label: string; value: T; options: readonly { value: T; label: string }[]; disabled?: boolean; onCommit: (v: T) => void }) {
  return (
    <Row label={p.label} htmlFor={p.id}>
      <select id={p.id} data-testid={p.id} value={p.value} disabled={p.disabled} onChange={(e) => p.onCommit(e.target.value as T)} className={INPUT + " truncate"}>
        {p.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </Row>
  );
}

export function Segments<T extends string>(p: { id: string; label: string; value: T; options: readonly { value: T; label: string; icon?: ReactNode }[]; disabled?: boolean; onCommit: (v: T) => void }) {
  return (
    <div className={ROW}>
      <span className="w-16 shrink-0 text-muted-foreground" id={`${p.id}-label`}>{p.label}</span>
      <div role="radiogroup" aria-labelledby={`${p.id}-label`} className="flex flex-wrap gap-1">
        {p.options.map((o) => (
          <button
            key={o.value} type="button" role="radio" aria-checked={p.value === o.value} aria-label={o.label} title={o.label}
            data-testid={`${p.id}-${o.value}`} disabled={p.disabled} onClick={() => p.onCommit(o.value)}
            className={cn(tabClass(p.value === o.value), "justify-center px-2 max-sm:h-11 max-sm:min-w-11 pointer-coarse:h-11 disabled:opacity-40")}
          >{o.icon ?? o.label}</button>
        ))}
      </div>
    </div>
  );
}

export function IconButton(p: { testid: string; label: string; onClick: () => void; disabled?: boolean; pressed?: boolean; children: ReactNode }) {
  return (
    <button
      type="button" data-testid={p.testid} aria-label={p.label} title={p.label} aria-pressed={p.pressed} disabled={p.disabled} onClick={p.onClick}
      className="grid size-8 max-sm:size-11 pointer-coarse:size-11 focus-visible:ring-2 focus-visible:ring-gray-400 shrink-0 place-items-center rounded-[10px] text-muted-foreground transition-colors duration-100 hover:bg-gray-900 hover:text-foreground disabled:opacity-35 disabled:hover:bg-transparent aria-pressed:text-foreground"
    >{p.children}</button>
  );
}
