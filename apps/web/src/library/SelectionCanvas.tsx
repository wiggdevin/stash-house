"use client";
import { appPath, BATCH_SAVES_MAX } from "@stash/schema";
import { useQuery } from "@tanstack/react-query";
import { LayoutDashboard, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { CanvasPick, CanvasTarget, StartCanvasReceipt } from "@/canvas";
import { canvasPath, fetchCanvasList } from "@/canvas/recent";
import { cn } from "@/lib/cn";
import { Button, Row } from "@/ui";
import { SaveDialogFrame } from "./boards/BatchDialog";
import { clearSelection, selection, useSelection } from "./stores";
import { showToast } from "./Toast";

type Retry = { selection: ReturnType<typeof selection.get>; receipt: StartCanvasReceipt; name: string };

function commonReason(failed: { reason: string }[]) {
  const counts = new Map<string, number>();
  for (const { reason } of failed) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}

export function SelectionCanvas<T extends CanvasPick>({ picks, title, retain, disabled, variant, dialog }: {
  dialog?: { open: boolean; setOpen: (open: boolean) => void };
  variant?: "primary" | "quiet";
  picks: readonly T[]; title: string; retain: (remaining: T[]) => void; disabled?: boolean;
}) {
  const sel = useSelection(), job = useRef<AbortController | null>(null);
  const [localOpen, setLocalOpen] = useState(false), [progress, setProgress] = useState<{ processed: number; total: number } | null>(null);
  const { open, setOpen } = dialog ?? { open: localOpen, setOpen: setLocalOpen };
  const [retry, setRetry] = useState<Retry | null>(null);
  const pending = retry?.selection === sel ? retry : null;
  const blocked = disabled || !picks.length || picks.length > BATCH_SAVES_MAX;
  const path = appPath("/api/canvases");
  const list = useQuery({
    queryKey: ["canvas-list", path], enabled: open && !blocked && progress === null, staleTime: 0, retry: false,
    queryFn: async ({ signal }) => {
      const canvases = await fetchCanvasList(path, signal);
      if (!canvases) throw new Error("Could not load canvases");
      return canvases;
    },
  });
  useEffect(() => () => { job.current?.abort(); job.current = null; }, []);
  const close = () => {
    if (job.current) job.current.abort();
    else setOpen(false);
  };

  async function send(target: CanvasTarget, name: string) {
    if (blocked || job.current || sel !== selection.get()) return;
    const controller = new AbortController();
    job.current = controller;
    const current = () => job.current === controller && selection.get() === sel && appPath("/api/canvases") === path;
    const report = (processed: number, total: number) => setProgress({ processed, total });
    report(0, picks.length);
    try {
      const { batchCanvasPicks } = await import("@/canvas");
      if (!current()) return;
      const result = await batchCanvasPicks(picks, target, report, controller.signal);
      if (!current()) return;
      const { placed, failed, receipt } = result;
      const link = receipt?.registered ? { href: canvasPath(receipt.canvasId), label: "Open canvas" } : undefined;
      if (failed.length) {
        retain(failed.map((f) => f.pick));
        setRetry(receipt ? { selection: selection.get(), receipt, name } : null);
        showToast({ tone: "error", link, durationMs: 12000,
          message: `${placed.length} added · ${failed.length} failed · ${commonReason(failed)}` });
      } else {
        clearSelection();
        showToast({ message: `${placed.length} added to canvas`, link });
      }
    } catch {
      if (current()) showToast({ tone: "error", message: "Could not load canvas tools. Try again." });
    } finally {
      if (job.current === controller) { job.current = null; setProgress(null); setOpen(false); }
    }
  }

  const label = pending ? "Retry canvas" : "Canvas";
  return (
    <>
      <Button variant={variant ?? "secondary"} icon={variant ? undefined : LayoutDashboard} aria-label={variant ? label : undefined} aria-haspopup="dialog" disabled={blocked} onClick={() => setOpen(true)}
        className={cn(variant ? "min-h-control-lg px-2 text-sm sm:px-4" : "min-h-control-lg gap-float",
          variant === "primary" && "max-sm:mx-1 focus-visible:outline-black")}>
        {pending && variant ? <span>Retry<span className="max-sm:sr-only"> canvas</span></span> : label}
      </Button>
      {open && <SaveDialogFrame title="Add to canvas" close={close}>
        {progress !== null ? <p role="status" className="py-3 tabular-nums">Adding to canvas · {progress.processed} of {progress.total}</p>
          : blocked ? <p role="alert">Check your selection before adding to a canvas.</p> : <>
            {pending && <Row onClick={() => send({ receipt: pending.receipt }, pending.name)}>Retry · {pending.name}</Row>}
            <Row aria-label="New canvas" onClick={() => send({ title }, title)}>
              <Plus className="size-4 shrink-0" aria-hidden />New canvas<span className="truncate text-muted-foreground">{title}</span>
            </Row>
            {(!list.data || list.data.some(c => c.id !== pending?.receipt.canvasId)) && <ul aria-label="Canvases" className="mt-2 border-t border-border pt-2">
              {list.isPending && <li role="status" className="p-3">Loading canvases…</li>}
              {list.isError && <li role="alert">Could not load canvases. <Button variant="quiet" className="min-h-control-lg underline" onClick={() => void list.refetch()}>Try again</Button></li>}
              {list.data?.map((c) => c.id !== pending?.receipt.canvasId && <li key={c.id}>
                <Row onClick={() => send({ canvasId: c.id }, c.title)}>{c.title}</Row>
              </li>)}
            </ul>}
          </>}
      </SaveDialogFrame>}
    </>
  );
}
