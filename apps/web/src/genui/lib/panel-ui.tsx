"use client";
import { Badge, control } from "@/ui";
import { Renderer, type Library } from "@openuidev/react-lang";
import { appPath, ItemResponseSchema, type StashItem } from "@stash/schema";
import { motion, useReducedMotion } from "motion/react";
import { REDUCED, RISE } from "@/agent-ui/dock/motion";
import { usePanelErrors } from "@/genui/PanelBoundary";

// Class helpers for the maker inspectors that share these actions.
export const PANEL_BUTTON = control("primary", "sm");
export const PANEL_LABEL = "text-xs leading-4 font-normal text-muted-foreground";
export const PANEL_RUBRIC = "text-xs leading-4 font-medium text-muted-foreground";

// Each swatch keeps room for its full hex code.
export const SWATCH_GRID = "grid grid-cols-[repeat(auto-fill,minmax(4rem,1fr))] gap-2";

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
  <div className="flex min-w-0 items-center gap-stack">
    <h3 data-testid="genui-made-by" className={`${PANEL_LABEL} min-w-0 flex-1 truncate`}>{kind} · <span className="text-gray-200">{title}</span></h3>
    {chip && <Badge data-testid={chipTestId} title={chipTitle} className={chipClassName}>{chip}</Badge>}
  </div>
);

export function PanelStatus({ status, blocked, testId }: { status: { tone: "ok" | "error"; text: string; seq: number } | null; blocked?: string | null; testId: string }) {
  const reduced = !!useReducedMotion();
  return (
    <div className="min-h-4" aria-live="polite">
      {blocked ? <p data-testid={testId} className="text-xs text-muted-foreground">{blocked}</p> : status ? (
        <motion.p key={status.seq} data-testid={testId} data-tone={status.tone} role={status.tone === "error" ? "alert" : "status"} className={"text-xs " + (status.tone === "error" ? "text-destructive" : "text-muted-foreground")} {...statusMotion(reduced)}>
          {status.text}
        </motion.p>
      ) : null}
    </div>
  );
}
