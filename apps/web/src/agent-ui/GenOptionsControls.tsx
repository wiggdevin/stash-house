"use client";
/**
 * Model menu and level sliders for an image generation (G1). The menu is the dock's native select (as ModelPicker);
 * the level and the quality are native range inputs with their stop names under them. A model with one level shows no
 * slider; a quality slider shows only on a model that has one.
 */
import type { GenMode, GenOptionParam, GenOptions } from "@stash/schema";
import { ChevronDown } from "lucide-react";
import { useId } from "react";
import { cn } from "@/lib/cn";
import { findModel, resolveChoice, type GenChoice } from "./genOptions";

const stopName = (v: string) => (/^\d+(\.\d+)?k$/i.test(v) ? v.toUpperCase() : v.charAt(0).toUpperCase() + v.slice(1));

export function Stops({ label, param, value, disabled, testid, onChange }: { label: string; param: GenOptionParam; value: string; disabled?: boolean; testid: string; onChange: (v: string) => void }) {
  const id = useId();
  const i = Math.max(0, param.values.indexOf(value));
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <div className="flex items-baseline justify-between gap-2 text-[12px]">
        <label htmlFor={id} className="text-muted-foreground">
          {label}
        </label>
        <span data-testid={`${testid}-value`} className="text-gray-200 tabular-nums">
          {stopName(param.values[i]!)}
        </span>
      </div>
      <input
        id={id}
        type="range"
        data-testid={testid}
        min={0}
        max={param.values.length - 1}
        step={1}
        value={i}
        disabled={disabled}
        aria-valuetext={stopName(param.values[i]!)}
        onChange={(e) => onChange(param.values[Number(e.target.value)] ?? param.default)}
        className="h-4 w-full cursor-pointer accent-white disabled:cursor-not-allowed max-sm:h-11"
      />
      <div aria-hidden className="flex justify-between text-[11px] text-gray-400 tabular-nums">
        {param.values.map((v) => (
          <span key={v}>{stopName(v)}</span>
        ))}
      </div>
    </div>
  );
}

export function GenOptionsControls({
  options,
  mode,
  value,
  disabled,
  onChange,
  className,
}: {
  options: GenOptions;
  mode: GenMode;
  value: GenChoice;
  disabled?: boolean;
  onChange: (c: GenChoice) => void;
  className?: string;
}) {
  const id = useId();
  const model = findModel(options, value.model);
  const models = options.models.filter((m) => m.modes.includes(mode));
  const level = model?.resolution ?? (model?.quality?.level ? model.quality : null);
  const quality = model?.quality && !model.quality.level ? model.quality : null;
  return (
    <div data-testid="gen-options" className={cn("flex min-w-0 flex-col gap-2", className)}>
      <label htmlFor={id} className="relative inline-flex h-8 min-w-0 items-center gap-1 self-start rounded-full text-xs text-gray-300 hover:text-white max-sm:h-11">
        <span className="sr-only">Image model</span>
        <select
          id={id}
          data-testid="gen-model"
          aria-label="Image model"
          value={model?.id ?? value.model}
          disabled={disabled}
          onChange={(e) => onChange(resolveChoice(options, mode, { model: e.target.value }))}
          className="max-w-56 cursor-pointer appearance-none truncate rounded-full bg-transparent pr-5 outline-none focus-visible:ring-2 focus-visible:ring-[rgb(255_255_255/.32)] disabled:cursor-not-allowed max-sm:min-h-11"
        >
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.id === options.defaults[mode] ? `${m.label} (default)` : m.label}
            </option>
          ))}
        </select>
        <ChevronDown className="pointer-events-none absolute right-0 size-3.5 text-gray-400" aria-hidden />
      </label>
      {level && level.values.length > 1 ? (
        <Stops
          label="Level"
          testid="gen-level"
          param={level}
          value={(model?.resolution ? value.resolution : value.quality) ?? level.default}
          disabled={disabled}
          onChange={(v) => onChange(model?.resolution ? { ...value, resolution: v } : { ...value, quality: v })}
        />
      ) : null}
      {quality && quality.values.length > 1 ? (
        <Stops label="Quality" testid="gen-quality" param={quality} value={value.quality ?? quality.default} disabled={disabled} onChange={(v) => onChange({ ...value, quality: v })} />
      ) : null}
    </div>
  );
}
