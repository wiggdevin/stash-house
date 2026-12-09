"use client";
/** Controlled type tester: sample text, size, weight, style and one slider per variation axis. */
import { useId } from "react";
import type { FontFamilyItem } from "@stash/schema";
import { cn } from "@/lib/cn";
import { fontStack } from "./font-face";

export interface TesterState {
  text: string;
  size: number;
  weight: number;
  style: "normal" | "italic";
  axes: Record<string, number>;
}

export const DEFAULT_SAMPLE = "Sphinx of black quartz, judge my vow";

export function defaultTester(item: FontFamilyItem): TesterState {
  const p = item.payload;
  const wght = p.axes.find((a) => a.tag === "wght");
  return {
    text: p.sampleText ?? DEFAULT_SAMPLE,
    size: 64,
    weight: wght?.default ?? (p.weights.includes(400) ? 400 : (p.weights[0] ?? 400)),
    style: "normal",
    axes: Object.fromEntries(p.axes.map((a) => [a.tag, a.default])),
  };
}

/** Axis tags are four letters; anything else is dropped from font-variation-settings. */
export function variationSettings(axes: Record<string, number>): string | undefined {
  const parts = Object.entries(axes)
    .filter(([tag, v]) => /^[A-Za-z0-9]{4}$/.test(tag) && Number.isFinite(v))
    .map(([tag, v]) => `"${tag}" ${v}`);
  return parts.length ? parts.join(", ") : undefined;
}

export function Specimen({ item, state, testId, className }: { item: FontFamilyItem; state: TesterState; testId: string; className?: string }) {
  return (
    <p
      data-testid={testId}
      className={cn("break-words text-white", className)}
      style={{
        fontFamily: fontStack(item),
        fontSize: state.size,
        lineHeight: 1.1,
        fontWeight: state.weight,
        fontStyle: state.style,
        fontVariationSettings: variationSettings(state.axes),
      }}
    >
      {state.text || item.payload.family}
    </p>
  );
}

export function TesterControls({ item, state, onChange, testIdPrefix = "font" }: {
  item: FontFamilyItem;
  state: TesterState;
  onChange: (patch: Partial<TesterState>) => void;
  testIdPrefix?: string;
}) {
  const p = item.payload;
  const id = useId();
  const italic = p.styles.includes("italic") || p.files.some((f) => f.style === "italic");
  return (
    <div className="space-y-4">
      <label htmlFor={`${id}-text`} className="block space-y-1 text-xs text-muted-foreground">
        <span>Sample text</span>
        <input
          id={`${id}-text`}
          data-testid={`${testIdPrefix}-sample-text`}
          value={state.text}
          onChange={(e) => onChange({ text: e.target.value })}
          className="block h-9 w-full rounded-md border border-input bg-gray-950 px-3 text-sm text-white"
        />
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <Slider id={`${id}-size`} testId={`${testIdPrefix}-size`} label="Size" unit="px" min={8} max={200} step={1} value={state.size} onChange={(v) => onChange({ size: v })} />
        {p.axes.map((a) => (
          <Slider
            key={a.tag}
            id={`${id}-axis-${a.tag}`}
            testId={`${testIdPrefix}-axis-${a.tag}`}
            label={`Axis ${a.tag}`}
            min={a.min}
            max={a.max}
            step={a.max - a.min > 10 ? 1 : 0.1}
            value={state.axes[a.tag] ?? a.default}
            onChange={(v) => {
              const axes = { ...state.axes, [a.tag]: v };
              onChange(a.tag === "wght" ? { axes, weight: v } : { axes });
            }}
          />
        ))}
      </div>
      {p.weights.length > 0 ? (
        <div role="group" aria-label="Weight" className="flex flex-wrap gap-1.5">
          {p.weights.map((w) => (
            <button
              key={w}
              type="button"
              data-testid={`${testIdPrefix}-weight-${w}`}
              aria-label={`Weight ${w}`}
              aria-pressed={state.weight === w}
              onClick={() => onChange(p.axes.some((a) => a.tag === "wght") ? { weight: w, axes: { ...state.axes, wght: w } } : { weight: w })}
              className={chipClass(state.weight === w)}
            >
              {w}
            </button>
          ))}
        </div>
      ) : null}
      {italic ? (
        <div role="group" aria-label="Style" className="flex gap-1.5">
          {(["normal", "italic"] as const).map((s) => (
            <button
              key={s}
              type="button"
              data-testid={`${testIdPrefix}-style-${s}`}
              aria-label={`Style ${s}`}
              aria-pressed={state.style === s}
              onClick={() => onChange({ style: s })}
              className={chipClass(state.style === s)}
            >
              {s === "normal" ? "Roman" : "Italic"}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function chipClass(on: boolean) {
  return cn(
    "inline-flex h-7 items-center rounded-md border px-2.5 text-[12px] font-medium transition-colors duration-over",
    on ? "border-gray-400 bg-gray-700 text-white" : "border-gray-700 bg-gray-800 text-gray-300 hover:text-white",
  );
}

function Slider({ id, testId, label, unit = "", min, max, step, value, onChange }: {
  id: string;
  testId: string;
  label: string;
  unit?: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onChange: (v: number) => void;
}) {
  return (
    <label htmlFor={id} className="block space-y-1 text-xs text-muted-foreground">
      <span className="flex justify-between">
        <span>{label}</span>
        <span className="font-mono text-gray-300">
          {value}
          {unit}
        </span>
      </span>
      <input
        id={id}
        data-testid={testId}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v)) onChange(v);
        }}
        className="block w-full accent-white"
      />
    </label>
  );
}
