"use client";
import { Frame, Loader2 } from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/cn";
import { showToast } from "./Toast";

async function placeItemWithToast(itemId: string): Promise<boolean> {
  try {
    const { placeOnCanvas } = await import("@/canvas");
    const url = await placeOnCanvas(itemId);
    showToast({ message: `Placed on canvas “${decodeURIComponent(url.split("/").pop() ?? "")}”`, link: { href: url, label: "Open canvas" } });
    return true;
  } catch (err) {
    showToast({ message: `Could not place on canvas: ${err instanceof Error ? err.message.replace(/^placeOnCanvas: /, "") : String(err)}`, tone: "error", durationMs: 8000 });
    return false;
  }
}

export async function placeItemOrThrow(itemId: string): Promise<void> {
  if (!(await placeItemWithToast(itemId))) throw new Error("it was not placed. Try again.");
}

export function PlaceOnCanvasButton({ itemId, itemTitle, compact = false, className }: { itemId: string; itemTitle?: string; compact?: boolean; className?: string }) {
  const [busy, setBusy] = useState(false);
  const label = busy ? "Placing on canvas…" : "Place on canvas";
  return (
    <button type="button" data-testid="place-on-canvas" aria-label={itemTitle ? `${label} · ${itemTitle}` : label} title={label} aria-busy={busy || undefined} disabled={busy}
      onClick={async (e) => { e.preventDefault(); e.stopPropagation(); setBusy(true); await placeItemWithToast(itemId); setBusy(false); }}
      className={cn("inline-flex h-9 items-center gap-2 rounded-full bg-gray-900 px-4 text-sm font-medium text-white transition-colors duration-over hover:bg-gray-800 disabled:opacity-70", compact && "w-9 justify-center bg-gray-900/85 px-0 backdrop-blur", className)}>
      {busy ? <Loader2 aria-hidden className="size-4 animate-spin" /> : <Frame aria-hidden className="size-4" />}
      {!compact && <span className="hidden sm:inline">Place on canvas</span>}
    </button>
  );
}
