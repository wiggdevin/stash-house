"use client";
import { SitePreviewKeyMessageSchema, SitePreviewMessageSchema, type SitePreviewKeyMessage, type SitePreviewMessage } from "@stash/schema";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ScopedIframe } from "@/lib/auth/scoped-tags";

export const DEVICES = [
  { id: "desktop", label: "Desktop", width: 1440, height: 900 },
  { id: "tablet", label: "Tablet", width: 820, height: 1180 },
  { id: "phone", label: "Phone", width: 390, height: 844 },
] as const;
export type DeviceId = (typeof DEVICES)[number]["id"];

const GAP = 24, CHROME = 12;

export function DeviceFrames({ src, pageTitle, show, selectedId, onSelect, onKey, maxHeight }: {
  src: string; pageTitle: string; show: readonly DeviceId[]; selectedId: string | null;
  onSelect: (msg: SitePreviewMessage) => void; onKey?: (key: SitePreviewKeyMessage["key"]) => void; maxHeight?: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(([e]) => setWidth(e!.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const frames = useRef(new Map<DeviceId, HTMLIFrameElement>());
  const devices = DEVICES.filter((d) => show.includes(d.id));
  const pixels = devices.reduce((n, d) => n + d.width, 0);
  const fixed = GAP * (devices.length - 1) + CHROME * devices.length;
  const scale = width > fixed ? Math.min(1, (width - fixed) / pixels, maxHeight ? maxHeight / Math.max(...devices.map((d) => d.height)) : 1) : 0;

  const highlight = useCallback(
    (frame: HTMLIFrameElement | null | undefined) => frame?.contentWindow?.postMessage({ type: "stash-site-highlight", stashId: selectedId }, "*"),
    [selectedId],
  );
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (![...frames.current.values()].some((f) => f.contentWindow !== null && e.source === f.contentWindow)) return;
      const msg = SitePreviewMessageSchema.safeParse(e.data);
      if (msg.success) return onSelect(msg.data);
      const key = SitePreviewKeyMessageSchema.safeParse(e.data);
      if (key.success) onKey?.(key.data.key);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [onSelect, onKey]);
  useEffect(() => { for (const f of frames.current.values()) highlight(f); }, [highlight]);

  return (
    <div ref={box} className="flex w-full min-w-0 items-start justify-center" style={{ gap: GAP }} data-testid="site-device-frames">
      {scale > 0 && devices.map((d) => (
        <figure key={d.id} className="m-0 flex shrink-0 flex-col gap-2" data-testid={`site-device-${d.id}`}>
          <figcaption className="text-[13px] leading-4 font-medium text-gray-300">
            {d.label} <span className="text-muted-foreground tabular-nums">{d.width}</span>
          </figcaption>
          <div className="overflow-hidden rounded-2xl bg-gray-950 p-1.5 ring-1 ring-white/5">
            <div className="overflow-hidden rounded-[10px] bg-white" style={{ width: d.width * scale, height: d.height * scale }}>
              <ScopedIframe
                ref={(el) => { if (el) frames.current.set(d.id, el); else frames.current.delete(d.id); }}
                src={src} title={`${d.label} preview: ${pageTitle}`} sandbox="allow-scripts" referrerPolicy="no-referrer"
                onLoad={(e) => highlight(e.currentTarget)} className="block origin-top-left border-0"
                style={{ width: d.width, height: d.height, transform: `scale(${scale})` }} data-testid={`site-preview-${d.id}`}
              />
            </div>
          </div>
        </figure>
      ))}
    </div>
  );
}
