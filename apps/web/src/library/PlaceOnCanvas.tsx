"use client";
import { LayoutDashboard, Loader2 } from "lucide-react";
import { useState, type MouseEvent } from "react";
import { cn } from "@/lib/cn";
import { IconButton, Row } from "@/ui";
import { keepPlaced } from "@/agent-ui/keep-placed";
import { showToast } from "./Toast";

async function placeItemWithToast(itemId: string): Promise<boolean> {
  try {
    const { placeOnCanvas } = await import("@/canvas");
    const url = await placeOnCanvas(itemId);
    await keepPlaced(itemId);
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

export function PlaceOnCanvasButton({ itemId, itemTitle, compact = false, menu = false, className }: { itemId: string; itemTitle?: string; compact?: boolean; menu?: boolean; className?: string }) {
  const [busy, setBusy] = useState(false);
  const label = busy ? "Placing on canvas…" : "Place on canvas";
  const props = {
    "data-testid": "place-on-canvas",
    onClick: async (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      setBusy(true);
      await placeItemWithToast(itemId);
      setBusy(false);
    },
  };
  if (menu) return <Row {...props} disabled={busy} aria-busy={busy}>
    {busy ? <Loader2 aria-hidden className="size-4 motion-safe:animate-spin" /> : <LayoutDashboard aria-hidden className="size-4" />}
    {label}
  </Row>;
  return <IconButton {...props} icon={LayoutDashboard} size={compact ? "sm" : "lg"} busy={busy}
    label={itemTitle ? `${label} · ${itemTitle}` : label}
    className={cn(compact && "bg-gray-900/85 text-white backdrop-blur", className)} />;
}
