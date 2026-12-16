"use client";
/**
 * "Place on canvas" (grid tile hover actions and the item page or modal). Calls the canvas's placeOnCanvas()
 * (docs/CONTRACT.md, canvas section): the item goes on the canvas this browser opened last, else "main", at a
 * free spot. On success a toast links to the canvas; on failure the toast shows the error and nothing navigates.
 * The canvas module (Hocuspocus provider, doc ops) loads only on click, so the grid bundle stays small.
 */
import { Frame, Loader2 } from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/cn";
import { showToast } from "./Toast";

export async function placeItemWithToast(itemId: string): Promise<boolean> {
  try {
    const { placeOnCanvas } = await import("@/canvas");
    const url = await placeOnCanvas(itemId);
    const name = decodeURIComponent(url.split("/").pop() ?? "");
    showToast({ message: `Placed on canvas “${name}”`, link: { href: url, label: "Open canvas" } });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message.replace(/^placeOnCanvas: /, "") : String(err);
    showToast({ message: `Could not place on canvas: ${msg}`, tone: "error", durationMs: 8000 });
    return false;
  }
}

/**
 * As placeItemWithToast, but a failure rejects, so a caller that shows its own "Placed" state (the dock's result cards
 * and the arrival tray, slice 2F decision d) shows the failure instead. The toast still carries the full error.
 */
export async function placeItemOrThrow(itemId: string): Promise<void> {
  if (!(await placeItemWithToast(itemId))) throw new Error("it was not placed. Try again.");
}

export function PlaceOnCanvasButton({ itemId, itemTitle, compact = false, className }: { itemId: string; itemTitle?: string; compact?: boolean; className?: string }) {
  const [busy, setBusy] = useState(false);
  const label = busy ? "Placing on canvas…" : "Place on canvas";
  return (
    <button
      type="button"
      data-testid="place-on-canvas"
      aria-label={itemTitle ? `${label} · ${itemTitle}` : label}
      title={label}
      aria-busy={busy || undefined}
      disabled={busy}
      onClick={async (e) => {
        e.preventDefault();
        e.stopPropagation();
        setBusy(true);
        await placeItemWithToast(itemId);
        setBusy(false);
      }}
      className={cn(
        "inline-flex h-9 items-center gap-2 rounded-full bg-gray-900 px-4 text-sm font-medium text-white transition-colors duration-over hover:bg-gray-800 disabled:opacity-70",
        compact && "w-9 justify-center bg-gray-900/85 px-0 backdrop-blur",
        className,
      )}
    >
      {busy ? <Loader2 aria-hidden className="size-4 animate-spin" /> : <Frame aria-hidden className="size-4" />}
      {compact ? null : <span className="hidden sm:inline">Place on canvas</span>}
    </button>
  );
}
