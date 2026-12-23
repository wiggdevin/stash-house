"use client";
import { useState, type ReactNode } from "react";
import type { SizedMedia } from "@stash/schema";
import { Markdown } from "@/lib/Markdown";
import { displayUrl } from "@/lib/display";
import { PreviewImg } from "@/lib/preview-img";
import { cn } from "@/lib/cn";

export function Bubble({ children }: { children: ReactNode }) {
  return <div className="inner-rim ml-auto w-fit max-w-5/6 rounded-card bg-raised px-panel py-stack text-sm2 break-words whitespace-pre-wrap text-white">{children}</div>;
}

export function Prose({ children }: { children: string }) {
  return <Markdown prose>{children}</Markdown>;
}

export function MediaGrid({ children }: { children: ReactNode }) {
  return <div className="grid w-full max-w-160 grid-cols-2 gap-stack">{children}</div>;
}

type MediaProps = {
  media: SizedMedia | null;
  label: string;
  sizes?: string;
  badge?: ReactNode;
  actions?: ReactNode;
  fit?: "cover" | "contain";
};
export function MediaCard({ media, label, badge, actions, sizes = "auto, (min-width: 640px) 314px, calc(50vw - 6px)", fit = "cover" }: MediaProps) {
  const src = displayUrl(media?.media);
  const [failed, setFailed] = useState<string>();
  return (
    <figure className="group relative min-w-0 overflow-hidden rounded-card bg-surface">
      {src && src !== failed
        ? <PreviewImg src={src} intrinsicWidth={media?.width} sizes={sizes} loading="lazy" decoding="async"
            alt="" onFail={() => setFailed(src)}
            className={cn("aspect-square w-full", fit === "contain" ? "bg-paper object-contain p-panel" : "object-cover")} />
        : <div className="grid aspect-square place-items-center bg-raised text-xs text-muted-foreground">No preview</div>}
      {badge != null && <div className="absolute top-float left-float rounded-control bg-raised px-2 py-1 text-xs text-white tabular-nums">{badge}</div>}
      {actions && <div className="ui-card-actions absolute top-float right-float flex gap-1 rounded-control bg-raised">{actions}</div>}
      <figcaption className="truncate px-stack py-float text-sm2 text-foreground">{label}</figcaption>
    </figure>
  );
}
