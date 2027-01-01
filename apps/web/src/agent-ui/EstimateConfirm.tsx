"use client";
import { PAID_RUN_OFF_MESSAGE, type GenEstimate, type GenMode, type GenOptionParam, type GenOptions } from "@stash/schema";
import { ChevronDown, ImageUp } from "lucide-react";
import { useId, useRef, type RefObject } from "react";
import { cn } from "@/lib/cn";
import { useFocusTrap } from "@/library/focus-trap";
import { findModel, resolveChoice, type GenChoice } from "./genOptions";
import { credits as creditWords, stopName } from "./makeBar";
import { useDismiss } from "./shared";
import { Badge, Button, focusRing, Surface } from "@/ui";

export function Stops({ label, param, value, disabled, testid, onChange }: { label: string; param: GenOptionParam; value: string; disabled?: boolean; testid: string; onChange: (v: string) => void }) {
  const id = useId(), i = Math.max(0, param.values.indexOf(value));
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <div className="flex items-baseline justify-between gap-2 text-xs"><label htmlFor={id} className="text-muted-foreground">{label}</label><span data-testid={`${testid}-value`} className="text-foreground tabular-nums">{stopName(param.values[i]!)}</span></div>
      <input id={id} type="range" data-testid={testid} min={0} max={param.values.length - 1} step={1} value={i} disabled={disabled} aria-valuetext={stopName(param.values[i]!)} onChange={(e) => onChange(param.values[Number(e.target.value)] ?? param.default)} className={cn(focusRing, "h-4 w-full cursor-pointer rounded-control accent-white disabled:cursor-not-allowed max-sm:h-11 pointer-coarse:h-11")} />
      <div aria-hidden className="flex justify-between text-xs text-muted-foreground tabular-nums">{param.values.map((v) => <span key={v}>{stopName(v)}</span>)}</div>
    </div>
  );
}
export function GenOptionsControls({ options, mode, value, disabled, onChange, className }: { options: GenOptions; mode: GenMode; value: GenChoice; disabled?: boolean; onChange: (c: GenChoice) => void; className?: string }) {
  const id = useId(), model = findModel(options, value.model), models = options.models.filter((m) => m.modes.includes(mode));
  const level = model?.resolution ?? (model?.quality?.level ? model.quality : null), quality = model?.quality && !model.quality.level ? model.quality : null;
  return (
    <div data-testid="gen-options" className={cn("flex min-w-0 flex-col gap-2", className)}>
      <label htmlFor={id} className="relative inline-flex max-w-full min-w-0 items-center self-start">
        <span className="sr-only">Image model</span>
        <select id={id} data-testid="gen-model" aria-label="Image model" value={model?.id ?? value.model} disabled={disabled} onChange={(e) => onChange(resolveChoice(options, mode, { model: e.target.value }))} className={cn(focusRing, "h-8 max-w-full cursor-pointer appearance-none truncate rounded-control bg-gray-800 pr-8 pl-3 text-xs text-white hover:bg-gray-700 disabled:cursor-not-allowed disabled:text-muted-foreground max-sm:h-11 pointer-coarse:h-11")}>
          {models.map((m) => <option key={m.id} value={m.id}>{m.id === options.defaults[mode] ? `${m.label} (default)` : m.label}</option>)}
        </select>
        <ChevronDown className="pointer-events-none absolute right-3 size-3.5 text-muted-foreground" aria-hidden />
      </label>
      {level && level.values.length > 1 && <Stops label="Level" testid="gen-level" param={level} value={(model?.resolution ? value.resolution : value.quality) ?? level.default} disabled={disabled} onChange={(v) => onChange(model?.resolution ? { ...value, resolution: v } : { ...value, quality: v })} />}
      {quality && quality.values.length > 1 && <Stops label="Quality" testid="gen-quality" param={quality} value={value.quality ?? quality.default} disabled={disabled} onChange={(v) => onChange({ ...value, quality: v })} />}
    </div>
  );
}

const stop = (v: string) => (/^\d+(\.\d+)?k$/i.test(v) ? v.toUpperCase() : v);
export const choiceLine = (e: GenEstimate, options?: GenOptions | null) => e.provider === "codex" ? "Codex Images" : [e.provider, (options && findModel(options, e.model)?.label) || e.model, e.resolution ? stop(e.resolution) : null, e.quality ? stop(e.quality) : null].filter(Boolean).join(" · ");
export const frameNote = (e: GenEstimate, withSize = false) => e.frame ? `Lands in ${e.frame.name ?? "the frame"} (${e.frame.width} × ${e.frame.height})${withSize && e.aspect && e.width && e.height ? ` · the picture is ${e.aspect}, ${e.provider === "mock" ? "" : "about "}${e.width} × ${e.height} px` : ""}${e.frame.crop ? `, cropped: the picture is ${e.aspect} and the frame is not` : ""}${e.frame.smaller ? ", smaller than the frame" : ""}.` : null;

const RIGHTS_WORDS = { educational: "Reference only", "open-licence": "Open licence", owned: "Owned" } as const;
export function RightsChip({ use, commercialUse }: { use: keyof typeof RIGHTS_WORDS; commercialUse: boolean }) {
  return <Badge data-testid="rights-chip" data-rights={use}>{RIGHTS_WORDS[use]}<span className="text-muted-foreground"> · {commercialUse ? "commercial OK" : "no commercial"}</span></Badge>;
}

export const referenceNotice = (count: number) => count === 1 ? "Sends this image to OpenAI" : `Sends ${count} images to OpenAI`;
export const subscriptionNote = "Uses your ChatGPT subscription. Plan limits apply.";

export function EstimateConfirm({ estimate, title, note, busy = false, onRun, onCancel, className, options, mode = "generate", choice, onChoice, stale = false, error, returnRef, count = 1, total: totalIn, lines, quotes }: {
  estimate: GenEstimate; title: string; note?: string | null; busy?: boolean; onRun: () => void; onCancel: () => void; className?: string; options?: GenOptions | null; mode?: GenMode; choice?: Partial<GenChoice>; onChoice?: (c: GenChoice) => void; stale?: boolean; error?: string | null; returnRef?: RefObject<HTMLElement | null>; count?: number; total?: number; lines?: readonly GenEstimate[]; quotes?: readonly GenEstimate[];
}) {
  const ref = useRef<HTMLDivElement>(null), paidOff = options?.paidRun === false;
  useFocusTrap(ref, true, returnRef);
  useDismiss(true, () => { if (!busy) onCancel(); }, (n) => !n || n === document.body || !!ref.current?.contains(n), false);
  const subscription = estimate.provider === "codex" && (quotes ?? lines ?? []).every((line) => line.provider === "codex");
  const many = count > 1, total = totalIn ?? (lines ? lines.reduce((n, l) => n + l.credits, 0) : estimate.credits * count), left = Math.max(0, estimate.dailyCap - estimate.spentToday), refusedLine = (quotes ?? lines)?.find((l) => !l.allowed);
  const allowed = estimate.allowed && !refusedLine && (!many || total <= left), frameText = frameNote(estimate, true);
  const reason = !estimate.allowed || refusedLine ? ((refusedLine ?? estimate).reason ?? "Not allowed right now.") : `${count} pictures cost ${creditWords(total)}; ${left} ${left === 1 ? "is" : "are"} left today.`;
  return (
    <Surface variant="raised" ref={ref} role="dialog" aria-modal="true" aria-label={`${title}: ${subscription ? "confirm generation" : "confirm cost"}`} data-hotkey-boundary="" data-testid="estimate-confirm" data-allowed={allowed} onPointerDown={(e) => e.stopPropagation()} className={cn("z-50 w-[min(360px,calc(100vw-1rem))] text-sm", className)}>
      <p className="font-medium text-white">{title}</p>
      {lines ? <ol data-testid="estimate-lines" className="mt-1 flex flex-col gap-0.5 text-xs text-muted-foreground">{lines.map((l, i) => <li key={l.approvalKey ?? i} data-testid="estimate-line" className="flex justify-between gap-3"><span className="min-w-0 truncate">{i + 1}. {choiceLine(l, options)}</span><span className="shrink-0 text-white tabular-nums">{l.provider === "codex" ? "Subscription" : creditWords(l.credits)}</span></li>)}</ol>
        : <p data-testid="estimate-choice" className="mt-0.5 text-xs text-muted-foreground">{choiceLine(estimate, options)}</p>}
      {frameText && <p data-testid="estimate-frame" className="mt-0.5 text-xs text-muted-foreground">{frameText}</p>}
      {options && onChoice && <GenOptionsControls options={options} mode={mode} disabled={busy} onChange={onChoice} className="mt-3" value={resolveChoice(options, mode, choice ?? { model: estimate.model, resolution: estimate.resolution ?? null, quality: estimate.quality ?? null })} />}
      {subscription ? <p className="mt-3 text-xs text-muted-foreground">{subscriptionNote}</p> : <dl data-stale={stale || undefined} className={cn("mt-3 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-xs", stale && "opacity-50")}>
        <dt className="text-muted-foreground">Estimate</dt><dd data-testid="estimate-credits" className="text-right text-white tabular-nums">{lines ? `Total ${creditWords(total)}` : many ? `${count} × ${creditWords(estimate.credits)} = ${creditWords(total)}` : creditWords(estimate.credits)}</dd>
        <dt className="text-muted-foreground">Spent today</dt><dd data-testid="estimate-spend" className="text-right tabular-nums">{estimate.spentToday} of {estimate.dailyCap}{allowed && <span className="text-muted-foreground"> → {estimate.spentToday + total}</span>}</dd>
      </dl>}
      {!subscription && estimate.livePrice === false && <p data-testid="estimate-fixed" className="mt-2 text-xs text-muted-foreground">Fixed price: {estimate.provider} gives no live quote.</p>}
      {stale && <p data-testid="estimate-stale" role="status" className={cn("mt-3 text-xs", error ? "text-destructive" : "text-muted-foreground")}>{error ?? (subscription ? "Checking settings…" : "Checking the price for this choice…")}</p>}
      {note && <p className="mt-3 text-xs text-foreground">{note}</p>}
      {paidOff && <p data-testid="paid-run-off" role="status" className="mt-3 text-xs text-muted-foreground">{PAID_RUN_OFF_MESSAGE}</p>}
      {!allowed && <p data-testid="estimate-reason" role="alert" className="mt-3 text-xs text-destructive">{reason}</p>}
      {estimate.sendsMedia.length > 0 && (
        <div data-testid="estimate-sends-media" className="mt-3 border-t border-white/10 pt-3">
          <p className={cn("flex items-center gap-1.5 text-xs", subscription ? "text-foreground" : "text-muted-foreground")}><ImageUp className="size-3.5" aria-hidden />{estimate.provider === "codex" ? referenceNotice(estimate.sendsMedia.length) : <>{estimate.sendsMedia.length === 1 ? "This image leaves this machine" : `These ${estimate.sendsMedia.length} images leave this machine`} (sent to {estimate.provider})</>}</p>
          <ul className="mt-2 flex max-h-40 flex-col gap-1.5 overflow-y-auto">{estimate.sendsMedia.map((m) => <li key={`${m.itemId}:${m.part ?? ""}`} data-testid="estimate-media" className="flex items-center justify-between gap-2"><span className="min-w-0 truncate text-xs text-foreground" title={m.title}>{m.title || m.itemId}{m.part && <span className="text-muted-foreground"> · {m.part}</span>}</span><RightsChip use={m.rightsUse} commercialUse={m.commercialUse} /></li>)}</ul>
        </div>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="quiet" data-autofocus="" data-testid="estimate-cancel" disabled={busy} onClick={onCancel}>Cancel</Button>
        <Button data-testid="estimate-run" disabled={!allowed || busy || stale || paidOff} busy={busy || undefined} onClick={onRun}>{subscription ? (many ? `Run ${count}` : "Run") : many ? `Run ${count} · ${creditWords(total)}` : `Run · ${creditWords(estimate.credits)}`}</Button>
      </div>
    </Surface>
  );
}
