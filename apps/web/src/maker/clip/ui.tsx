/** Small controls shared by the clip panel (Savee maker panel values: docs/design/DESIGN.md "Maker layer patterns"). */
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/cn";

export const focusRing = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white/70";

export function IconButton({ label, className, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      {...rest}
      className={cn(
        "grid size-8 shrink-0 place-items-center rounded-full max-sm:size-11 pointer-coarse:size-11 text-gray-300 transition-colors duration-150 hover:bg-white/10 hover:text-white disabled:pointer-events-none disabled:opacity-35",
        focusRing,
        className,
      )}
    >
      {children}
    </button>
  );
}

/** Pill tabs / segmented choice: 24px high, active off-white at 85% with dark text. */
export function Segmented<T extends string | number>({
  label,
  value,
  options,
  onChange,
  testId,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (v: T) => void;
  testId: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1" data-testid={testId}>
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          data-testid={`${testId}-${o.value}`}
          onClick={() => onChange(o.value)}
          className={cn(
            "h-6 rounded-full px-3.5 text-xs font-medium transition-colors duration-150 max-sm:h-11 max-sm:min-w-11 pointer-coarse:h-11 pointer-coarse:min-w-11",
            o.value === value ? "bg-white/85 text-[#0e0e0e]" : "text-gray-300 hover:bg-white/10",
            focusRing,
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** A labelled number field in seconds (or px); commits on blur or Enter, clamps through the edit functions. */
export function NumberField({
  label,
  value,
  step = 0.1,
  min,
  max,
  unit,
  onCommit,
  testId,
}: {
  label: string;
  value: number;
  step?: number;
  min?: number;
  max?: number;
  unit?: string;
  onCommit: (v: number) => void;
  testId: string;
}) {
  const shown = Math.round(value * 100) / 100;
  return (
    <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-gray-400">
      <span>{label}</span>
      <span className="flex h-8 items-center gap-1 rounded-[10px] bg-white/[0.06] px-2.5 focus-within:ring-1 focus-within:ring-white/40 max-sm:h-11 pointer-coarse:h-11">
        <input
          key={value}
          type="number"
          inputMode="decimal"
          defaultValue={shown}
          step={step}
          min={min}
          max={max}
          aria-label={label}
          data-testid={testId}
          className="h-full w-full min-w-0 bg-transparent text-sm text-white tabular-nums outline-none"
          onBlur={(e) => {
            // An empty or half-typed field reads as "" (Number("") is 0): put the value back instead of committing 0.
            // Only a change from the shown, rounded value is an edit; leaving the field untouched commits nothing.
            const text = e.currentTarget.value.trim();
            const v = Number(text);
            if (text === "" || e.currentTarget.validity.badInput || !Number.isFinite(v)) e.currentTarget.value = String(shown);
            else if (v !== shown) onCommit(v);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
        />
        {unit ? <span className="text-gray-500">{unit}</span> : null}
      </span>
    </label>
  );
}

export function Section({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="flex flex-col gap-2.5 border-t border-white/[0.06] px-4 py-3.5" aria-label={title}>
      <div className="flex h-6 items-center justify-between">
        <h3 className="text-xs font-medium text-white">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}
