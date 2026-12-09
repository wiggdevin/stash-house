"use client";
/**
 * Estimate confirm (owner: Agent-B; DESIGN.md "Agent layer patterns"): a glass popover over the button that started it.
 * Shows the credits, today's spend of the cap, the reason when the run is not allowed (Run is then disabled), and every
 * image that will leave this machine (sent to the provider) with its rights chip. A modal: focus starts on Cancel, Tab
 * stays inside, Escape (with focus inside) or Cancel closes it and focus goes back to the button that opened it.
 */
import type { GenEstimate } from "@stash/schema";
import { ImageUp, Loader2 } from "lucide-react";
import { useEffect, useRef } from "react";
import { useFocusTrap } from "@/library/focus-trap";
import { cn } from "@/lib/cn";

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
}: {
  estimate: GenEstimate;
  title: string;
  note?: string | null;
  busy?: boolean;
  onRun: () => void;
  onCancel: () => void;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // A paid action: focus starts on Cancel so a repeated Enter cannot start the run; Tab stays inside until it closes.
  useFocusTrap(ref);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const at = document.activeElement;
      if (at && at !== document.body && !ref.current?.contains(at)) return; // Escape in the chat dock is the dock's
      e.stopPropagation();
      e.preventDefault();
      onCancel();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onCancel]);

  const after = estimate.spentToday + estimate.credits;
  return (
    <div
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label={`${title}: confirm cost`}
      data-hotkey-boundary=""
      data-testid="estimate-confirm"
      data-allowed={estimate.allowed}
      onPointerDown={(e) => e.stopPropagation()}
      className={cn(
        "z-50 w-[min(360px,calc(100vw-1rem))] rounded-2xl border-[1.5px] border-white/10 bg-gray-950/90 p-4 text-sm text-white shadow-2xl backdrop-blur-[50px]",
        className,
      )}
    >
      <p className="font-medium text-white">{title}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">
        {estimate.provider} · {estimate.model}
      </p>

      <dl className="mt-3 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-xs">
        <dt className="text-muted-foreground">Cost</dt>
        <dd data-testid="estimate-credits" className="text-right text-white tabular-nums">
          {estimate.credits} {estimate.credits === 1 ? "credit" : "credits"}
        </dd>
        <dt className="text-muted-foreground">Spent today</dt>
        <dd data-testid="estimate-spend" className="text-right tabular-nums">
          {estimate.spentToday} of {estimate.dailyCap}
          {estimate.allowed ? <span className="text-muted-foreground"> → {after}</span> : null}
        </dd>
      </dl>

      {note ? <p className="mt-3 text-xs text-amber-200">{note}</p> : null}
      {!estimate.allowed ? (
        <p data-testid="estimate-reason" role="alert" className="mt-3 text-xs text-destructive">
          {estimate.reason ?? "Not allowed right now."}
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
          onClick={onCancel}
          className="h-9 rounded-full px-4 text-muted-foreground max-sm:h-11 transition-colors duration-over hover:text-white"
        >
          Cancel
        </button>
        <button
          type="button"
          data-testid="estimate-run"
          disabled={!estimate.allowed || busy}
          aria-busy={busy || undefined}
          onClick={onRun}
          className="inline-flex h-9 items-center gap-2 rounded-full bg-white px-4 font-medium max-sm:h-11 text-black transition-colors duration-over hover:bg-gray-200 disabled:cursor-not-allowed disabled:bg-gray-800 disabled:text-muted-foreground"
        >
          {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
          Run · {estimate.credits} {estimate.credits === 1 ? "credit" : "credits"}
        </button>
      </div>
    </div>
  );
}
