"use client";
/**
 * Small inspector controls in the Savee panel style (DESIGN "Maker layer patterns": #151515 surface, 28-34px rows,
 * 100ms standard row transitions). Inputs keep a local draft and commit on Enter or blur, so typing "1" on the way
 * to "120" never writes a 1px font. Escape restores the doc value.
 */
import { tabClass } from "@/tray/style";
import { cn } from "@/lib/cn";
import { useEffect, useRef, useState, type ReactNode } from "react";

const ROW = "flex min-h-8 min-w-0 items-center gap-2 text-[13px] leading-4";
export const INPUT =
  "h-8 max-sm:h-11 pointer-coarse:h-11 min-w-0 flex-1 rounded-[10px] bg-gray-900 px-2 text-[13px] text-foreground outline-none transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] focus-visible:ring-2 focus-visible:ring-gray-400 disabled:opacity-40";

/** `tight` is for one-letter labels in a two-column pair (X/Y, W/H). */
export function Row({ label, htmlFor, tight, note, children }: { label: string; htmlFor?: string; tight?: boolean; note?: ReactNode; children: ReactNode }) {
  // A note wraps onto its own line inside the same row, so the input it follows is never remounted (and keeps focus).
  return (
    <div className={note ? ROW + " flex-wrap" : ROW}>
      <label htmlFor={htmlFor} className={(tight ? "w-4" : "w-16") + " shrink-0 text-muted-foreground"}>
        {label}
      </label>
      {children}
      {note || null}
    </div>
  );
}

/** Shown under a field whose blur did not write because someone else changed the value while it was typed. */
function ConflictNote({ id }: { id: string }) {
  return (
    <p id={`${id}-conflict`} data-testid={`${id}-conflict`} role="status" className="basis-full text-xs leading-4 text-muted-foreground">
      Changed by someone else. Enter replaces theirs, Escape takes theirs.
    </p>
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

export function NumField(props: {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
  tight?: boolean;
  onCommit: (v: number) => void;
}) {
  const f = useDraft(fmt(props.value));
  /** `replace`: Enter writes even over a peer's change made while typing; a blur does not (Astra review WARN 2). */
  const commit = (replace: boolean) => {
    const v = Number(f.draft);
    // An empty, invalid or untouched draft (typed back to where it began) writes nothing and takes the doc value.
    if (f.draft.trim() === "" || !Number.isFinite(v) || f.untouched()) return f.settle(fmt(props.value));
    if (!replace && f.theirs()) return f.setConflict(true);
    const c = Math.min(props.max, Math.max(props.min, v));
    f.settle(fmt(c));
    if (c !== props.value) props.onCommit(c);
  };
  return (
    <Row label={props.label} htmlFor={props.id} tight={props.tight} note={f.conflict && <ConflictNote id={props.id} />}>
      <input
        id={props.id}
        data-testid={props.id}
        type="number"
        inputMode="decimal"
        min={props.min}
        max={props.max}
        step={props.step ?? 1}
        disabled={props.disabled}
        value={f.draft}
        aria-describedby={f.conflict ? `${props.id}-conflict` : undefined}
        onChange={(e) => f.setDraft(e.target.value)}
        onBlur={() => commit(false)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit(true);
          else if (e.key === "Escape" && (f.conflict || f.draft !== fmt(props.value))) {
            e.preventDefault();
            f.settle(fmt(props.value));
          }
        }}
        className={INPUT + " tabular-nums"}
      />
    </Row>
  );
}
const fmt = (v: number) => String(Math.round(v * 100) / 100);

/**
 * A field's draft over its doc value. Untouched, the draft follows the doc. Once typed into, it holds: a peer's or an
 * agent's change to the same field must not wipe it (audit 2026-12-15). `theirs()` is true when the doc value changed
 * since the typing began; a blur then does not write over it (`conflict` shows why) until Enter or Escape decides.
 */
function useDraft(value: string) {
  const [draft, setDraft] = useState(value);
  const [conflict, setConflict] = useState(false);
  /** The doc value the draft started from. */
  const base = useRef(value);
  useEffect(() => {
    if (draft !== base.current) return;
    base.current = value;
    setDraft(value);
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps -- only a new doc value re-syncs
  const settle = (v: string) => {
    base.current = v;
    setDraft(v);
    setConflict(false);
  };
  return { draft, setDraft, conflict, setConflict, settle, untouched: () => draft === base.current, theirs: () => draft !== base.current && value !== base.current };
}

export function TextField(props: {
  id: string;
  label: string;
  value: string;
  max: number;
  disabled?: boolean;
  placeholder?: string;
  onCommit: (v: string) => void;
}) {
  const f = useDraft(props.value);
  const commit = (replace: boolean) => {
    // A draft typed back to where it began is untouched: it writes nothing and takes the doc value.
    if (f.untouched()) return f.settle(props.value);
    if (!replace && f.theirs()) return f.setConflict(true);
    const v = f.draft.trim().slice(0, props.max);
    f.settle(v);
    if (v !== props.value) props.onCommit(v);
  };
  return (
    <Row label={props.label} htmlFor={props.id} note={f.conflict && <ConflictNote id={props.id} />}>
      <input
        id={props.id}
        data-testid={props.id}
        value={f.draft}
        maxLength={props.max}
        placeholder={props.placeholder}
        disabled={props.disabled}
        aria-describedby={f.conflict ? `${props.id}-conflict` : undefined}
        onChange={(e) => f.setDraft(e.target.value)}
        onBlur={() => commit(false)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit(true);
          else if (e.key === "Escape" && (f.conflict || f.draft !== props.value)) {
            e.preventDefault();
            f.settle(props.value);
          }
        }}
        className={INPUT}
      />
    </Row>
  );
}

const HEX = /^#([0-9a-f]{6}|[0-9a-f]{8})$/i;

/** A colour well plus its hex; `allowNone` adds a "None" toggle for nullable fills and strokes. */
export function ColorField(props: {
  id: string;
  label: string;
  value: string | null;
  disabled?: boolean;
  allowNone?: boolean;
  onCommit: (v: string | null) => void;
}) {
  const [draft, setDraft] = useState(props.value ?? "");
  useEffect(() => setDraft(props.value ?? ""), [props.value]);
  const commit = (raw: string) => {
    const v = raw.trim().toLowerCase();
    const hex = v.startsWith("#") ? v : `#${v}`;
    if (v === "" && props.allowNone) return props.value !== null && props.onCommit(null);
    if (!HEX.test(hex)) return setDraft(props.value ?? "");
    if (hex !== props.value) props.onCommit(hex);
  };
  return (
    <Row label={props.label} htmlFor={props.id}>
      <input
        type="color"
        data-testid={`${props.id}-well`}
        aria-label={`${props.label} colour`}
        disabled={props.disabled}
        value={(props.value ?? "#000000").slice(0, 7)}
        onChange={(e) => commit(e.target.value + ((props.value?.length ?? 0) === 9 ? props.value!.slice(7) : ""))}
        className="size-8 max-sm:size-11 pointer-coarse:size-11 focus-visible:ring-2 focus-visible:ring-gray-400 shrink-0 cursor-pointer rounded-[10px] border border-gray-800 bg-transparent p-0.5 disabled:opacity-40"
      />
      <input
        id={props.id}
        data-testid={props.id}
        value={draft}
        placeholder={props.allowNone ? "None" : "#RRGGBB"}
        spellCheck={false}
        disabled={props.disabled}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit((e.target as HTMLInputElement).value);
          else if (e.key === "Escape" && draft !== (props.value ?? "")) {
            e.preventDefault();
            setDraft(props.value ?? "");
          }
        }}
        className={INPUT + " font-mono"}
      />
    </Row>
  );
}

export function SelectField<T extends string>(props: {
  id: string;
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  disabled?: boolean;
  onCommit: (v: T) => void;
}) {
  return (
    <Row label={props.label} htmlFor={props.id}>
      <select
        id={props.id}
        data-testid={props.id}
        value={props.value}
        disabled={props.disabled}
        onChange={(e) => props.onCommit(e.target.value as T)}
        className={INPUT + " truncate"}
      >
        {props.options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </Row>
  );
}

/** A pill segment control (the colour-grid toolbar tabs: 24px, p4x14, 13/16px 500, active off-white at 85%). */
export function Segments<T extends string>(props: {
  id: string;
  label: string;
  value: T;
  options: readonly { value: T; label: string; icon?: ReactNode }[];
  disabled?: boolean;
  onCommit: (v: T) => void;
}) {
  return (
    <div className={ROW}>
      <span className="w-16 shrink-0 text-muted-foreground" id={`${props.id}-label`}>
        {props.label}
      </span>
      <div role="radiogroup" aria-labelledby={`${props.id}-label`} className="flex flex-wrap gap-1">
        {props.options.map((o) => (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={props.value === o.value}
            aria-label={o.label}
            title={o.label}
            data-testid={`${props.id}-${o.value}`}
            disabled={props.disabled}
            onClick={() => props.onCommit(o.value)}
            className={cn(tabClass(props.value === o.value), "justify-center px-2 max-sm:h-11 max-sm:min-w-11 pointer-coarse:h-11 disabled:opacity-40")}
          >
            {o.icon ?? o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function IconButton(props: { testid: string; label: string; onClick: () => void; disabled?: boolean; pressed?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      data-testid={props.testid}
      aria-label={props.label}
      title={props.label}
      aria-pressed={props.pressed}
      disabled={props.disabled}
      onClick={props.onClick}
      className="grid size-8 max-sm:size-11 pointer-coarse:size-11 focus-visible:ring-2 focus-visible:ring-gray-400 shrink-0 place-items-center rounded-[10px] text-muted-foreground transition-colors duration-100 hover:bg-gray-900 hover:text-foreground disabled:opacity-35 disabled:hover:bg-transparent aria-pressed:text-foreground"
    >
      {props.children}
    </button>
  );
}
