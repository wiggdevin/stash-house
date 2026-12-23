"use client";
import { useState, type ComponentPropsWithRef, type ReactNode } from "react";
import type { SizedMedia } from "@stash/schema";
import { Markdown } from "@/lib/Markdown";
import { displayUrl } from "@/lib/display";
import { PreviewImg } from "@/lib/preview-img";
import { cn } from "@/lib/cn";

export function Bubble({ children }: { children: ReactNode }) {
  return (
    <div className="ml-auto w-fit max-w-5/6 rounded-card bg-raised text-sm2 break-words whitespace-pre-wrap text-white">
      <div className="rounded-card bg-white/5 px-panel py-stack">{children}</div>
    </div>
  );
}

export function Prose({ children }: { children: string }) {
  return <Markdown prose>{children}</Markdown>;
}

export function MediaGrid({ className, ...props }: ComponentPropsWithRef<"div">) {
  return <div {...props} className={cn("grid w-full max-w-160 grid-cols-2 gap-stack", className)} />;
}

export function MediaFrame({ className, ...props }: ComponentPropsWithRef<"span">) {
  return <span {...props} className={cn("block w-full overflow-hidden rounded-card bg-raised", className)} />;
}

export function MediaTile({ src, label, actions, badge, thumbId }: {
  src: string | null; label: string; actions?: ReactNode; badge?: ReactNode; thumbId?: string;
}) {
  return <>
    {badge}
    <MediaFrame data-testid={thumbId} className="aspect-square">
      {src ? <PreviewImg src={src} sizes="auto, (max-width: 540px) calc(50vw - 34px), 314px" fallbackWidth={640} alt="" loading="lazy" decoding="async" draggable={false} className="size-full object-cover" />
        : <span className="grid size-full place-items-center p-stack text-center text-sm text-muted-foreground">{label}</span>}
    </MediaFrame>
    {actions && <span className="ui-card-actions absolute inset-x-1 bottom-1 flex flex-wrap justify-center gap-1 pointer-coarse:static pointer-coarse:mt-1 pointer-coarse:opacity-100">
      {actions}
    </span>}
  </>;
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
