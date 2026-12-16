/**
 * The motion panel's number field and segmented choice: the clip panel's controls (maker/clip/ui.tsx) with the input
 * filling its box and every target 44 px at ≤640 px (QA 2026-12-08: the clip versions measured 20-24 px at 390 px).
 */
import { cn } from "@/lib/cn";
import { focusRing } from "@/maker/clip/ui";

export function Segmented<T extends string | number>({ label, value, options, onChange, testId }: { label: string; value: T; options: readonly { value: T; label: string }[]; onChange: (v: T) => void; testId: string }) {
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
            "h-6 rounded-full px-3.5 text-xs font-medium transition-colors duration-150 max-sm:h-11 max-sm:min-w-11",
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

/** A labelled number field (seconds); commits on blur or Enter. The input is the whole box, so the box is the target. */
export function NumberField({ label, value, step = 0.1, min, max, unit, onCommit, testId }: { label: string; value: number; step?: number; min?: number; max?: number; unit?: string; onCommit: (v: number) => void; testId: string }) {
  return (
    <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-gray-400">
      <span>{label}</span>
      <span className="flex h-8 items-center gap-1 rounded-[10px] bg-white/[0.06] px-2.5 focus-within:ring-1 focus-within:ring-white/40 max-sm:h-11">
        <input
          key={value}
          type="number"
          inputMode="decimal"
          defaultValue={Math.round(value * 1000) / 1000}
          step={step}
          min={min}
          max={max}
          aria-label={label}
          data-testid={testId}
          className="h-full w-full min-w-0 bg-transparent text-sm text-white tabular-nums outline-none"
          onBlur={(e) => {
            const el = e.currentTarget;
            const raw = el.value.trim();
            const v = Number(raw);
            if (raw && Number.isFinite(v) && v !== value) onCommit(v);
            // An empty or refused entry shows the stored value again; an accepted one re-keys the input (key={value}).
            el.value = String(Math.round(value * 1000) / 1000);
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
