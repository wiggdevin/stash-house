"use client";
/**
 * Estimate confirm (owner: Agent-B; DESIGN.md "Agent layer patterns"): a glass popover over the button that started it.
 * Shows the credits, today's spend of the cap, the reason when the run is not allowed (Run is then disabled), and every
 * image that will leave this machine (sent to the provider) with its rights chip. A modal: focus starts on Cancel, Tab
 * stays inside, Escape (with focus inside) or Cancel closes it and focus goes back to the button that opened it (or to
 * `returnRef`, the image field, when the caller gives one).
 * G1: with `options`, the model menu and level sliders sit in the card; a change marks the price stale (`stale`: Run off,
 * the old numbers greyed) until the new estimate arrives. A provider without a live quote (Kie) says its price is fixed.
 * W2-1b: `count` > 1 (the make bar's count) shows N jobs of the same request: the total is count × the per-job credits
 * of `estimate` (the server prices each job; `total` when the caller has the sum), and a total above what is left
 * today disables Run with the reason. Fix batch 1 (W3): `lines`, the N quotes when they differ in choice or credits: each
 * line shows its own choice and credits, then the true sum; every quote must be allowed.
 */
import { PAID_RUN_OFF_MESSAGE, type GenEstimate, type GenMode, type GenOptions } from "@stash/schema";
import { ImageUp, Loader2 } from "lucide-react";
import { useEffect, useRef, type RefObject } from "react";
import { useFocusTrap } from "@/library/focus-trap";
import { cn } from "@/lib/cn";
import { GenOptionsControls } from "./GenOptionsControls";
import { findModel, resolveChoice, type GenChoice } from "./genOptions";

const stop = (v: string) => (/^\d+(\.\d+)?k$/i.test(v) ? v.toUpperCase() : v);

/** "Nano Banana Pro · 2K", "GPT Image 2 · 1K · low": the model and the level the estimate priced. */
export function choiceLine(estimate: GenEstimate, options?: GenOptions | null): string {
  const label = (options && findModel(options, estimate.model)?.label) || estimate.model;
  return [label, estimate.resolution ? stop(estimate.resolution) : null, estimate.quality ? stop(estimate.quality) : null].filter(Boolean).join(" · ");
}

const RIGHTS_WORDS = { educational: "Reference only", "open-licence": "Open licence", owned: "Owned" } as const;

export function RightsChip({ use, commercialUse }: { use: keyof typeof RIGHTS_WORDS; commercialUse: boolean }) {
  return (
    <span
      data-testid="rights-chip"
      data-rights={use}
      className={cn(
        "inline-flex h-6 shrink-0 items-center rounded-md border px-2 text-[12px] font-medium",
        use === "educational" ? "border-amber-400/30 bg-amber-400/10 text-amber-200" : "border-gray-700 bg-gray-800 text-gray-300",
      )}
      title={commercialUse ? "Commercial use allowed" : "No commercial use"}
    >
      {RIGHTS_WORDS[use]}
      {commercialUse ? null : <span className="ml-1 text-muted-foreground">· no commercial</span>}
    </span>
  );
}

export function EstimateConfirm({
  estimate,
  title,
  note,
  busy = false,
  onRun,
  onCancel,
  className,
  options,
  mode = "generate",
  choice,
  onChoice,
  stale = false,
  error,
  returnRef,
  count = 1,
  total: totalIn,
  lines,
  quotes,
}: {
  estimate: GenEstimate;
  title: string;
  note?: string | null;
  busy?: boolean;
  onRun: () => void;
  onCancel: () => void;
  className?: string;
  options?: GenOptions | null;
  mode?: GenMode;
  /** The choice on screen (the request's while stale); defaults to what the estimate priced. */
  choice?: Partial<GenChoice>;
  onChoice?: (c: GenChoice) => void;
  stale?: boolean;
  error?: string | null;
  returnRef?: RefObject<HTMLElement | null>;
  count?: number;
  total?: number;
  /** The N quotes, given only when they differ (then no "N × P" is shown). */
  lines?: readonly GenEstimate[];
  /** Every quote of a batch, however the lines are grouped for display: any one not allowed disables Run (NW2). */
  quotes?: readonly GenEstimate[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Paid Run is off in this build (the table says so): the price and the picker still show, Run cannot be pressed.
  const paidOff = options?.paidRun === false;
  // A paid action: focus starts on Cancel so a repeated Enter cannot start the run; Tab stays inside until it closes.
  useFocusTrap(ref, true, returnRef);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const at = document.activeElement;
      if (at && at !== document.body && !ref.current?.contains(at)) return; // Escape in the chat dock is the dock's
      e.stopPropagation();
      e.preventDefault();
      // While the run is starting nothing closes the card: the start must answer first (Sol review BLOCK 2).
      if (!busy) onCancel();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onCancel, busy]);

  const many = count > 1;
  const total = totalIn ?? (lines ? lines.reduce((n, l) => n + l.credits, 0) : estimate.credits * count);
  const after = estimate.spentToday + total;
  const left = Math.max(0, estimate.dailyCap - estimate.spentToday);
  // One job's estimate says whether one fits; N jobs must fit together.
  const refusedLine = (quotes ?? lines)?.find((l) => !l.allowed);
  const allowed = estimate.allowed && !refusedLine && (!many || total <= left);
  const reason = !estimate.allowed || refusedLine
    ? ((refusedLine ?? estimate).reason ?? "Not allowed right now.")
    : `${count} pictures cost ${total} ${total === 1 ? "credit" : "credits"}; ${left} ${left === 1 ? "is" : "are"} left today.`;
  const words = (n: number) => `${n} ${n === 1 ? "credit" : "credits"}`;
  return (
    <div
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label={`${title}: confirm cost`}
      data-hotkey-boundary=""
      data-testid="estimate-confirm"
      data-allowed={allowed}
      onPointerDown={(e) => e.stopPropagation()}
      className={cn(
        "z-50 w-[min(360px,calc(100vw-1rem))] rounded-2xl border-[1.5px] border-white/10 bg-gray-950/90 p-4 text-sm text-white shadow-2xl backdrop-blur-[50px]",
        className,
      )}
    >
      <p className="font-medium text-white">{title}</p>
      {lines ? (
        <ol data-testid="estimate-lines" className="mt-1 flex flex-col gap-0.5 text-xs text-muted-foreground">
          {lines.map((l, i) => (
            <li key={l.approvalKey ?? i} data-testid="estimate-line" className="flex justify-between gap-3">
              <span className="min-w-0 truncate">
                {i + 1}. {l.provider} · {choiceLine(l, options)}
              </span>
              <span className="shrink-0 text-white tabular-nums">{l.credits === 1 ? "1 credit" : `${l.credits} credits`}</span>
            </li>
          ))}
        </ol>
      ) : (
        <p data-testid="estimate-choice" className="mt-0.5 text-xs text-muted-foreground">
          {estimate.provider} · {choiceLine(estimate, options)}
        </p>
      )}
      {estimate.frame ? (
        // A frame target (W2-3 W3): where the picture lands, its aspect and size, and whether it is cropped, as the chat's card says.
        <p data-testid="estimate-frame" className="mt-0.5 text-xs text-muted-foreground">
          Lands in {estimate.frame.name ?? "the frame"} ({estimate.frame.width} × {estimate.frame.height})
          {estimate.aspect && estimate.width && estimate.height ? ` · the picture is ${estimate.aspect}, ${estimate.provider === "mock" ? "" : "about "}${estimate.width} × ${estimate.height} px` : ""}
          {estimate.frame.crop ? `, cropped: the picture is ${estimate.aspect} and the frame is not` : ""}
          {estimate.frame.smaller ? ", smaller than the frame" : ""}.
        </p>
      ) : null}

      {options && onChoice ? (
        <GenOptionsControls
          options={options}
          mode={mode}
          value={resolveChoice(options, mode, choice ?? { model: estimate.model, resolution: estimate.resolution ?? null, quality: estimate.quality ?? null })}
          disabled={busy}
          onChange={onChoice}
          className="mt-3"
        />
      ) : null}

      <dl data-stale={stale || undefined} className={cn("mt-3 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-xs", stale && "opacity-50")}>
        <dt className="text-muted-foreground">Estimate</dt>
        <dd data-testid="estimate-credits" className="text-right text-white tabular-nums">
          {lines ? `Total ${words(total)}` : many ? `${count} × ${words(estimate.credits)} = ${words(total)}` : words(estimate.credits)}
        </dd>
        <dt className="text-muted-foreground">Spent today</dt>
        <dd data-testid="estimate-spend" className="text-right tabular-nums">
          {estimate.spentToday} of {estimate.dailyCap}
          {allowed ? <span className="text-muted-foreground"> → {after}</span> : null}
        </dd>
      </dl>

      {estimate.livePrice === false ? (
        <p data-testid="estimate-fixed" className="mt-2 text-xs text-muted-foreground">
          Fixed price: {estimate.provider} gives no live quote.
        </p>
      ) : null}
      {stale ? (
        <p data-testid="estimate-stale" role="status" className={cn("mt-3 text-xs", error ? "text-destructive" : "text-muted-foreground")}>
          {error ?? "Checking the price for this choice…"}
        </p>
      ) : null}
      {note ? <p className="mt-3 text-xs text-amber-200">{note}</p> : null}
      {paidOff ? (
        <p data-testid="paid-run-off" role="status" className="mt-3 text-xs text-muted-foreground">
          {PAID_RUN_OFF_MESSAGE}
        </p>
      ) : null}
      {!allowed ? (
        <p data-testid="estimate-reason" role="alert" className="mt-3 text-xs text-destructive">
          {reason}
        </p>
      ) : null}

      {estimate.sendsMedia.length ? (
        <div data-testid="estimate-sends-media" className="mt-3 border-t border-white/10 pt-3">
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <ImageUp className="size-3.5" aria-hidden />
            {estimate.sendsMedia.length === 1 ? "This image leaves this machine" : `These ${estimate.sendsMedia.length} images leave this machine`}{" "}
            (sent to {estimate.provider})
          </p>
          <ul className="mt-2 flex max-h-40 flex-col gap-1.5 overflow-y-auto">
            {estimate.sendsMedia.map((m) => (
              <li key={`${m.itemId}:${m.part ?? ""}`} data-testid="estimate-media" className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate text-xs text-gray-200" title={m.title}>
                  {m.title || m.itemId}
                  {m.part ? <span className="text-muted-foreground"> · {m.part}</span> : null}
                </span>
                <RightsChip use={m.rightsUse} commercialUse={m.commercialUse} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="mt-4 flex justify-end gap-2">
        <button
          type="button"
          data-autofocus=""
          data-testid="estimate-cancel"
          disabled={busy}
          onClick={onCancel}
          className="h-9 rounded-full px-4 text-muted-foreground max-sm:h-11 transition-colors duration-over hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          data-testid="estimate-run"
          disabled={!allowed || busy || stale || paidOff}
          aria-busy={busy || undefined}
          onClick={onRun}
          className="inline-flex h-9 items-center gap-2 rounded-full bg-white px-4 font-medium max-sm:h-11 text-black transition-colors duration-over hover:bg-gray-200 disabled:cursor-not-allowed disabled:bg-gray-800 disabled:text-muted-foreground"
        >
          {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
          {many ? `Run ${count} · ${words(total)}` : `Run · ${words(estimate.credits)}`}
        </button>
      </div>
    </div>
  );
}
