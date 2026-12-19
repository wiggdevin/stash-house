"use client";
import { Renderer, type Library } from "@openuidev/react-lang";
import { appPath, ItemResponseSchema, type StashItem } from "@stash/schema";
import { motion, useReducedMotion } from "motion/react";
import { REDUCED, RISE } from "@/agent-ui/dock/motion";
import { usePanelErrors } from "@/genui/PanelBoundary";

export const PANEL_BUTTON = "min-h-9 max-sm:min-h-11 rounded-full bg-[#fdfdfd] px-3 text-xs font-medium text-[#0e0e0e] hover:bg-[#fdfdfd]/85 focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50";
export const PANEL_SECONDARY = "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-full border border-[#2f2f2f] px-3 text-xs font-medium text-[#d4d4d4] transition-colors duration-150 hover:bg-white/[.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 disabled:cursor-not-allowed disabled:opacity-40 max-sm:min-h-11";
export const PANEL_LABEL = "text-[11px] leading-4 font-normal text-gray-400";
export const PANEL_RUBRIC = "text-[10px] leading-3 font-medium tracking-[.08em] text-gray-500 uppercase";
export const PANEL_CHIP = "shrink-0 rounded-full border border-gray-800 px-2 py-0.5 text-[11px] leading-4 text-gray-300";

export const statusMotion = (reduced: boolean) =>
  reduced
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: REDUCED }
    : { initial: { opacity: 0, y: 4 }, animate: { opacity: 1, y: 0 }, transition: { y: RISE, opacity: { duration: 0.12, ease: "linear" as const } } };

export function scaleMotion(reduced: boolean, scale: number, withExit = true) {
  if (reduced) return { initial: { opacity: 0 }, animate: { opacity: 1 }, ...(withExit ? { exit: { opacity: 0, transition: REDUCED } } : {}), transition: REDUCED };
  const fade = { duration: withExit ? 0.1 : 0.12, ease: "linear" as const };
  return { initial: { opacity: 0, scale }, animate: { opacity: 1, scale: 1 }, ...(withExit ? { exit: { opacity: 0, transition: fade } } : {}), transition: { scale: RISE, opacity: fade } };
}

export async function fetchLibraryItem(id: string, signal?: AbortSignal): Promise<StashItem | null> {
  try {
    const res = await fetch(appPath(`/api/items/${encodeURIComponent(id)}`), { signal });
    const parsed = res.ok ? ItemResponseSchema.safeParse(await res.json()) : null;
    return parsed?.success ? parsed.data.item : null;
  } catch { return null; }
}

export const PanelRenderer = ({ library, program, live = false }: { library: Library; program: string; live?: boolean }) => (
  <Renderer library={library} response={program} isStreaming={live} publishObservability={false} onError={usePanelErrors()} />
);

export const PanelHead = ({ kind, title, chip, chipTestId, chipTitle, chipClassName = "" }: {
  kind: string; title: string; chip?: string | null; chipTestId?: string; chipTitle?: string; chipClassName?: string;
}) => (
  <div className="flex min-w-0 items-center gap-2">
    <h3 data-testid="genui-made-by" className={`${PANEL_LABEL} min-w-0 flex-1 truncate`}>{kind} · <span className="text-gray-200">{title}</span></h3>
    {chip && <span data-testid={chipTestId} title={chipTitle} className={`${PANEL_CHIP} ${chipClassName}`}>{chip}</span>}
  </div>
);

export function PanelStatus({ status, blocked, testId }: { status: { tone: "ok" | "error"; text: string; seq: number } | null; blocked?: string | null; testId: string }) {
  const reduced = !!useReducedMotion();
  return (
    <div className="min-h-4" aria-live="polite">
      {blocked ? <p data-testid={testId} className="text-xs text-muted-foreground">{blocked}</p> : status ? (
        <motion.p key={status.seq} data-testid={testId} data-tone={status.tone} role={status.tone === "error" ? "alert" : "status"} className={"text-xs " + (status.tone === "error" ? "text-[#fca5a5]" : "text-muted-foreground")} {...statusMotion(reduced)}>
          {status.text}
        </motion.p>
      ) : null}
    </div>
  );
}
