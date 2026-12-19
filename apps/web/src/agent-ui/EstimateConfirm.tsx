"use client";
import { PAID_RUN_OFF_MESSAGE, type GenEstimate, type GenMode, type GenOptionParam, type GenOptions } from "@stash/schema";
import { ChevronDown, ImageUp, Loader2 } from "lucide-react";
import { useEffect, useId, useRef, type RefObject } from "react";
import { cn } from "@/lib/cn";
import { useFocusTrap } from "@/library/focus-trap";
import { findModel, resolveChoice, type GenChoice } from "./genOptions";
import { credits as creditWords, stopName } from "./makeBar";

export function Stops({ label, param, value, disabled, testid, onChange }: { label: string; param: GenOptionParam; value: string; disabled?: boolean; testid: string; onChange: (v: string) => void }) {
  const id = useId(), i = Math.max(0, param.values.indexOf(value));
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <div className="flex items-baseline justify-between gap-2 text-[12px]">
        <label htmlFor={id} className="text-muted-foreground">{label}</label>
        <span data-testid={`${testid}-value`} className="text-gray-200 tabular-nums">{stopName(param.values[i]!)}</span>
      </div>
      <input id={id} type="range" data-testid={testid} min={0} max={param.values.length - 1} step={1} value={i} disabled={disabled}
        aria-valuetext={stopName(param.values[i]!)} onChange={(e) => onChange(param.values[Number(e.target.value)] ?? param.default)}
        className="h-4 w-full cursor-pointer accent-white disabled:cursor-not-allowed max-sm:h-11" />
      <div aria-hidden className="flex justify-between text-[11px] text-gray-400 tabular-nums">{param.values.map((v) => <span key={v}>{stopName(v)}</span>)}</div>
    </div>
  );
}

export function GenOptionsControls({ options, mode, value, disabled, onChange, className }: { options: GenOptions; mode: GenMode; value: GenChoice; disabled?: boolean; onChange: (c: GenChoice) => void; className?: string }) {
  const id = useId(), model = findModel(options, value.model), models = options.models.filter((m) => m.modes.includes(mode));
  const level = model?.resolution ?? (model?.quality?.level ? model.quality : null), quality = model?.quality && !model.quality.level ? model.quality : null;
  return (
    <div data-testid="gen-options" className={cn("flex min-w-0 flex-col gap-2", className)}>
      <label htmlFor={id} className="relative inline-flex h-8 min-w-0 items-center gap-1 self-start rounded-full text-xs text-gray-300 hover:text-white max-sm:h-11">
        <span className="sr-only">Image model</span>
        <select id={id} data-testid="gen-model" aria-label="Image model" value={model?.id ?? value.model} disabled={disabled}
          onChange={(e) => onChange(resolveChoice(options, mode, { model: e.target.value }))}
          className="max-w-56 cursor-pointer appearance-none truncate rounded-full bg-transparent pr-5 outline-none focus-visible:ring-2 focus-visible:ring-[rgb(255_255_255/.32)] disabled:cursor-not-allowed max-sm:min-h-11">
          {models.map((m) => <option key={m.id} value={m.id}>{m.id === options.defaults[mode] ? `${m.label} (default)` : m.label}</option>)}
        </select>
        <ChevronDown className="pointer-events-none absolute right-0 size-3.5 text-gray-400" aria-hidden />
      </label>
      {level && level.values.length > 1 && <Stops label="Level" testid="gen-level" param={level} value={(model?.resolution ? value.resolution : value.quality) ?? level.default} disabled={disabled} onChange={(v) => onChange(model?.resolution ? { ...value, resolution: v } : { ...value, quality: v })} />}
      {quality && quality.values.length > 1 && <Stops label="Quality" testid="gen-quality" param={quality} value={value.quality ?? quality.default} disabled={disabled} onChange={(v) => onChange({ ...value, quality: v })} />}
    </div>
  );
}

const stop = (v: string) => (/^\d+(\.\d+)?k$/i.test(v) ? v.toUpperCase() : v);
export function choiceLine(estimate: GenEstimate, options?: GenOptions | null): string {
  const label = (options && findModel(options, estimate.model)?.label) || estimate.model;
  return [label, estimate.resolution ? stop(estimate.resolution) : null, estimate.quality ? stop(estimate.quality) : null].filter(Boolean).join(" · ");
}

const RIGHTS_WORDS = { educational: "Reference only", "open-licence": "Open licence", owned: "Owned" } as const;
export function RightsChip({ use, commercialUse }: { use: keyof typeof RIGHTS_WORDS; commercialUse: boolean }) {
  return (
    <span data-testid="rights-chip" data-rights={use} title={commercialUse ? "Commercial use allowed" : "No commercial use"}
      className={cn("inline-flex h-6 shrink-0 items-center rounded-md border px-2 text-[12px] font-medium", use === "educational" ? "border-amber-400/30 bg-amber-400/10 text-amber-200" : "border-gray-700 bg-gray-800 text-gray-300")}>
      {RIGHTS_WORDS[use]}{!commercialUse && <span className="ml-1 text-muted-foreground">· no commercial</span>}
    </span>
  );
}

export function EstimateConfirm({
  estimate, title, note, busy = false, onRun, onCancel, className, options, mode = "generate", choice, onChoice, stale = false, error, returnRef, count = 1, total: totalIn, lines, quotes,
}: {
  estimate: GenEstimate; title: string; note?: string | null; busy?: boolean; onRun: () => void; onCancel: () => void;
  className?: string; options?: GenOptions | null; mode?: GenMode; choice?: Partial<GenChoice>; onChoice?: (c: GenChoice) => void;
  stale?: boolean; error?: string | null; returnRef?: RefObject<HTMLElement | null>; count?: number; total?: number;
  lines?: readonly GenEstimate[]; quotes?: readonly GenEstimate[];
}) {
  const ref = useRef<HTMLDivElement>(null), paidOff = options?.paidRun === false;
  useFocusTrap(ref, true, returnRef);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const at = document.activeElement;
      if (e.key !== "Escape" || (at && at !== document.body && !ref.current?.contains(at))) return;
      e.stopPropagation(); e.preventDefault();
      if (!busy) onCancel();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onCancel, busy]);

  const many = count > 1, total = totalIn ?? (lines ? lines.reduce((n, l) => n + l.credits, 0) : estimate.credits * count);
  const left = Math.max(0, estimate.dailyCap - estimate.spentToday), refusedLine = (quotes ?? lines)?.find((l) => !l.allowed);
  const allowed = estimate.allowed && !refusedLine && (!many || total <= left);
  const reason = !estimate.allowed || refusedLine
    ? ((refusedLine ?? estimate).reason ?? "Not allowed right now.")
    : `${count} pictures cost ${creditWords(total)}; ${left} ${left === 1 ? "is" : "are"} left today.`;

  return (
    <div ref={ref} role="dialog" aria-modal="true" aria-label={`${title}: confirm cost`} data-hotkey-boundary="" data-testid="estimate-confirm" data-allowed={allowed}
      onPointerDown={(e) => e.stopPropagation()}
      className={cn("z-50 w-[min(360px,calc(100vw-1rem))] rounded-2xl border-[1.5px] border-white/10 bg-gray-950/90 p-4 text-sm text-white shadow-2xl backdrop-blur-[50px]", className)}>
      <p className="font-medium text-white">{title}</p>
      {lines ? (
        <ol data-testid="estimate-lines" className="mt-1 flex flex-col gap-0.5 text-xs text-muted-foreground">
          {lines.map((l, i) => (
            <li key={l.approvalKey ?? i} data-testid="estimate-line" className="flex justify-between gap-3">
              <span className="min-w-0 truncate">{i + 1}. {l.provider} · {choiceLine(l, options)}</span>
              <span className="shrink-0 text-white tabular-nums">{creditWords(l.credits)}</span>
            </li>
          ))}
        </ol>
      ) : <p data-testid="estimate-choice" className="mt-0.5 text-xs text-muted-foreground">{estimate.provider} · {choiceLine(estimate, options)}</p>}
      {estimate.frame && (
        <p data-testid="estimate-frame" className="mt-0.5 text-xs text-muted-foreground">
          Lands in {estimate.frame.name ?? "the frame"} ({estimate.frame.width} × {estimate.frame.height})
          {estimate.aspect && estimate.width && estimate.height ? ` · the picture is ${estimate.aspect}, ${estimate.provider === "mock" ? "" : "about "}${estimate.width} × ${estimate.height} px` : ""}
          {estimate.frame.crop ? `, cropped: the picture is ${estimate.aspect} and the frame is not` : ""}{estimate.frame.smaller ? ", smaller than the frame" : ""}.
        </p>
      )}
      {options && onChoice && <GenOptionsControls options={options} mode={mode} disabled={busy} onChange={onChoice} className="mt-3" value={resolveChoice(options, mode, choice ?? { model: estimate.model, resolution: estimate.resolution ?? null, quality: estimate.quality ?? null })} />}
      <dl data-stale={stale || undefined} className={cn("mt-3 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-xs", stale && "opacity-50")}>
        <dt className="text-muted-foreground">Estimate</dt>
        <dd data-testid="estimate-credits" className="text-right text-white tabular-nums">{lines ? `Total ${creditWords(total)}` : many ? `${count} × ${creditWords(estimate.credits)} = ${creditWords(total)}` : creditWords(estimate.credits)}</dd>
        <dt className="text-muted-foreground">Spent today</dt>
        <dd data-testid="estimate-spend" className="text-right tabular-nums">{estimate.spentToday} of {estimate.dailyCap}{allowed && <span className="text-muted-foreground"> → {estimate.spentToday + total}</span>}</dd>
      </dl>
      {estimate.livePrice === false && <p data-testid="estimate-fixed" className="mt-2 text-xs text-muted-foreground">Fixed price: {estimate.provider} gives no live quote.</p>}
      {stale && <p data-testid="estimate-stale" role="status" className={cn("mt-3 text-xs", error ? "text-destructive" : "text-muted-foreground")}>{error ?? "Checking the price for this choice…"}</p>}
      {note && <p className="mt-3 text-xs text-amber-200">{note}</p>}
      {paidOff && <p data-testid="paid-run-off" role="status" className="mt-3 text-xs text-muted-foreground">{PAID_RUN_OFF_MESSAGE}</p>}
      {!allowed && <p data-testid="estimate-reason" role="alert" className="mt-3 text-xs text-destructive">{reason}</p>}
      {estimate.sendsMedia.length > 0 && (
        <div data-testid="estimate-sends-media" className="mt-3 border-t border-white/10 pt-3">
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <ImageUp className="size-3.5" aria-hidden />
            {estimate.sendsMedia.length === 1 ? "This image leaves this machine" : `These ${estimate.sendsMedia.length} images leave this machine`} (sent to {estimate.provider})
          </p>
          <ul className="mt-2 flex max-h-40 flex-col gap-1.5 overflow-y-auto">
            {estimate.sendsMedia.map((m) => (
              <li key={`${m.itemId}:${m.part ?? ""}`} data-testid="estimate-media" className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate text-xs text-gray-200" title={m.title}>{m.title || m.itemId}{m.part && <span className="text-muted-foreground"> · {m.part}</span>}</span>
                <RightsChip use={m.rightsUse} commercialUse={m.commercialUse} />
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" data-autofocus="" data-testid="estimate-cancel" disabled={busy} onClick={onCancel} className="h-9 rounded-full px-4 text-muted-foreground transition-colors duration-over hover:text-white disabled:cursor-not-allowed disabled:opacity-50 max-sm:h-11">Cancel</button>
        <button type="button" data-testid="estimate-run" disabled={!allowed || busy || stale || paidOff} aria-busy={busy || undefined} onClick={onRun}
          className="inline-flex h-9 items-center gap-2 rounded-full bg-white px-4 font-medium text-black transition-colors duration-over hover:bg-gray-200 disabled:cursor-not-allowed disabled:bg-gray-800 disabled:text-muted-foreground max-sm:h-11">
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
          {many ? `Run ${count} · ${creditWords(total)}` : `Run · ${creditWords(estimate.credits)}`}
        </button>
      </div>
    </div>
  );
}
