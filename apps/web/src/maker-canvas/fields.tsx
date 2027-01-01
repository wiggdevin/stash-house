"use client";
import type { LucideIcon } from "lucide-react";
import { SELECTED } from "@/canvas/chrome";
import { cn } from "@/lib/cn";
import { Button, focusRing, IconButton } from "@/ui";
import { useEffect, useRef, useState, type InputHTMLAttributes, type ReactNode } from "react";

const ROW = "flex min-h-8 min-w-0 items-center gap-2 text-xs";
const LABEL = "shrink-0 whitespace-nowrap text-muted-foreground";
export const inputClass = cn("h-8 min-w-0 flex-1 rounded-row bg-field px-2.5 text-xs text-foreground placeholder:text-muted-foreground disabled:opacity-40 max-sm:h-11 pointer-coarse:h-11", focusRing);
const HEX = /^#([0-9a-f]{6}|[0-9a-f]{8})$/i, fmt = (v: number) => String(Math.round(v * 100) / 100);

const Row = ({ label, htmlFor, tight, note, children }: { label: string; htmlFor?: string; tight?: boolean; note?: ReactNode; children: ReactNode }) => (
  <div className={note ? ROW + " flex-wrap" : ROW}><label htmlFor={htmlFor} className={cn(LABEL, tight ? "w-4" : "w-18")}>{label}</label>{children}{note || null}</div>
);

// `bare` keeps the heading for screen readers only, where the fields already say what the group is.
export const Section = ({ title, children, testid, bare }: { title: string; children: ReactNode; testid?: string; bare?: boolean }) => (
  <section data-testid={testid} aria-label={title} className="flex flex-col gap-1 px-3 py-2">
    <h3 className={bare ? "sr-only" : "pb-1 text-xs font-medium text-white"}>{title}</h3>
    {children}
  </section>
);

function useDraft(value: string) {
  const [draft, setDraft] = useState(value), [conflict, setConflict] = useState(false), base = useRef(value);
  useEffect(() => { if (draft === base.current) { base.current = value; setDraft(value); } }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  const settle = (v: string) => { base.current = v; setDraft(v); setConflict(false); };
  return { draft, setDraft, conflict, setConflict, settle, untouched: () => draft === base.current, theirs: () => draft !== base.current && value !== base.current };
}

function DraftInput({ id, label, value, tight, className, onCommitDraft, ...rest }: { id: string; label: string; value: string; tight?: boolean; onCommitDraft: (draft: string, f: ReturnType<typeof useDraft>, replace: boolean) => void } & Omit<InputHTMLAttributes<HTMLInputElement>, "id" | "value" | "onChange" | "onBlur" | "onKeyDown">) {
  const f = useDraft(value);
  return (
    <Row label={label} htmlFor={id} tight={tight} note={f.conflict && <p id={`${id}-conflict`} data-testid={`${id}-conflict`} role="status" className="basis-full text-xs text-muted-foreground">Changed by someone else. Enter replaces theirs, Escape takes theirs.</p>}>
      <input {...rest} id={id} data-testid={id} value={f.draft} aria-describedby={f.conflict ? `${id}-conflict` : undefined} onChange={(e) => f.setDraft(e.target.value)} onBlur={() => onCommitDraft(f.draft, f, false)} onKeyDown={(e) => { if (e.key === "Enter") onCommitDraft(f.draft, f, true); else if (e.key === "Escape" && (f.conflict || f.draft !== value)) { e.preventDefault(); f.settle(value); } }} className={cn(inputClass, className)} />
    </Row>
  );
}

// `whole`: the field shows whole numbers, so it takes them too. A fraction it cannot show would look like someone else's change.
export function NumField(p: { id: string; label: string; value: number; min: number; max: number; step?: number; disabled?: boolean; tight?: boolean; whole?: boolean; onCommit: (v: number) => void }) {
  const str = fmt(p.value);
  return (
    <DraftInput id={p.id} label={p.label} value={str} tight={p.tight} type="number" inputMode="decimal" min={p.min} max={p.max} step={p.step ?? 1} disabled={p.disabled} className="tabular-nums" onCommitDraft={(draft, f, replace) => {
      const v = Number(draft);
      if (draft.trim() === "" || !Number.isFinite(v) || f.untouched()) return f.settle(str);
      if (!replace && f.theirs()) return f.setConflict(true);
      const c = Math.min(p.max, Math.max(p.min, p.whole ? Math.round(v) : v));
      f.settle(fmt(c));
      if (c !== p.value) p.onCommit(c);
    }} />
  );
}

export const TextField = (p: { id: string; label: string; value: string; max: number; disabled?: boolean; placeholder?: string; onCommit: (v: string) => void }) => (
  <DraftInput id={p.id} label={p.label} value={p.value} maxLength={p.max} placeholder={p.placeholder} disabled={p.disabled} onCommitDraft={(draft, f, replace) => {
    if (f.untouched()) return f.settle(p.value);
    if (!replace && f.theirs()) return f.setConflict(true);
    const v = draft.trim().slice(0, p.max);
    f.settle(v);
    if (v !== p.value) p.onCommit(v);
  }} />
);

const WELL = "size-8 shrink-0 cursor-pointer appearance-none rounded-row bg-field p-1.5 disabled:cursor-not-allowed disabled:opacity-40 max-sm:size-11 pointer-coarse:size-11 "
  + "[&::-webkit-color-swatch-wrapper]:p-0 [&::-webkit-color-swatch]:rounded-control [&::-webkit-color-swatch]:border-white/20 [&::-moz-color-swatch]:rounded-control [&::-moz-color-swatch]:border-white/20";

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
      <input type="color" data-testid={`${p.id}-well`} aria-label={`${p.label} colour`} disabled={p.disabled} value={(p.value ?? "#000000").slice(0, 7)} onChange={(e) => commit(e.target.value + ((p.value?.length ?? 0) === 9 ? p.value!.slice(7) : ""))} className={cn(WELL, focusRing)} />
      <input id={p.id} data-testid={p.id} value={draft} placeholder={p.allowNone ? "None" : "#RRGGBB"} spellCheck={false} disabled={p.disabled} onChange={(e) => setDraft(e.target.value)} onBlur={(e) => commit(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") commit((e.target as HTMLInputElement).value); else if (e.key === "Escape" && draft !== (p.value ?? "")) { e.preventDefault(); setDraft(p.value ?? ""); } }} className={cn(inputClass, "tabular-nums")} />
    </Row>
  );
}

export const SelectField = <T extends string>(p: { id: string; label: string; value: T; options: readonly { value: T; label: string }[]; disabled?: boolean; onCommit: (v: T) => void }) => (
  <Row label={p.label} htmlFor={p.id}>
    <select id={p.id} data-testid={p.id} value={p.value} disabled={p.disabled} onChange={(e) => p.onCommit(e.target.value as T)} className={cn(inputClass, "truncate")}>{p.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
  </Row>
);

// A choice too wide to sit beside its label moves to the line below as a whole.
export const Segments = <T extends string>(p: { id: string; label: string; value: T; options: readonly { value: T; label: string; icon?: LucideIcon }[]; disabled?: boolean; onCommit: (v: T) => void }) => (
  <div className={cn(ROW, "flex-wrap gap-y-1")}>
    <span className={cn(LABEL, "w-18")} id={`${p.id}-label`}>{p.label}</span>
    <div role="radiogroup" aria-labelledby={`${p.id}-label`} className="flex max-w-full flex-wrap gap-1">
      {p.options.map(({ value, label, icon }) => {
        const checked = p.value === value;
        const radio = { role: "radio", "aria-checked": checked, "data-testid": `${p.id}-${value}`, disabled: p.disabled, onClick: () => p.onCommit(value) } as const;
        return icon
          ? <IconButton key={value} {...radio} className={cn(checked && SELECTED)} label={label} icon={icon} />
          : <Button key={value} {...radio} variant="quiet" size="sm" className={cn("px-2.5", checked && SELECTED)}>{label}</Button>;
      })}
    </div>
  </div>
);
