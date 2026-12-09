"use client";
/**
 * Side panel for a site frame (Maker-D): the site editor beside the canvas. Mounted by MakerPanelHost when a site
 * frame (or a node in one) is selected. A frame with no make yet offers "Start site", which creates the make
 * (POST /api/makes) and links the frame to it. Escape (with nothing selected inside) collapses the panel to a pill
 * and focus moves to that pill; the pill opens it again. It renders in the canvas inspector (one dock; under 640px the
 * inspector's bottom sheet), inside the canvas host, so data-hotkey-boundary and the pointer/wheel stops keep the host's keys, wheel and marquee out.
 */
import { setFrameMake } from "@stash/doc";
import { Globe, Loader2, Maximize2 } from "lucide-react";
import Link from "@/lib/auth/scoped-link";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { SiteApiError, siteApi } from "../site/client";
import { SiteEditor } from "../site/SiteEditor";
import type { MakerPanel, MakerPanelProps } from "../types";

/** A section of the canvas inspector (MakerPanelHost puts it in the inspector's panel slot), not a floating panel. */
const shell = "mx-2 my-2 flex flex-col rounded-[16px] border border-gray-800 bg-gray-950 text-white";

function SitePanel({ canvasId, doc, frame }: MakerPanelProps) {
  const [open, setOpen] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pill = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(open);

  useEffect(() => {
    if (wasOpen.current && !open) pill.current?.focus();
    wasOpen.current = open;
  }, [open]);

  const start = async () => {
    setCreating(true);
    setError(null);
    try {
      const make = await siteApi.ensureMake({ canvasId, frameId: frame.id, title: frame.name.trim() || "Site" });
      setFrameMake(doc, frame.id, make.id, "local-user");
    } catch (e) {
      const err = e instanceof SiteApiError ? e : null;
      setError(err?.unavailable ? "Starting a site is not available in this build yet (the make service answers 501)." : (err?.message ?? "The site could not be started."));
    } finally {
      setCreating(false);
    }
  };

  if (!open)
    return (
      <button
        ref={pill}
        type="button"
        onClick={() => setOpen(true)}
        onPointerDown={(e) => e.stopPropagation()}
        data-hotkey-boundary=""
        className="mx-2 my-2 inline-flex h-9 max-w-[calc(100%-1rem)] items-center gap-2 truncate rounded-full border border-gray-800 bg-gray-950 px-4 text-[14px] leading-5 text-white transition-colors duration-over hover:border-white/30"
        data-testid="site-panel-open"
      >
        <Globe className="size-4" aria-hidden />
        Site: {frame.name || "Untitled"}
      </button>
    );

  return (
    <section
      aria-label="Site maker"
      className={shell}
      data-testid="site-panel"
      data-hotkey-boundary=""
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      <div className="p-4">
        <div className="flex flex-col gap-4">
        {frame.makeId ? (
          <>
            <SiteEditor makeId={frame.makeId} variant="panel" title={frame.name} onClose={() => setOpen(false)} />
            <Link
              href={`/makes/site/${frame.makeId}`}
              className="inline-flex h-8 items-center justify-center gap-1.5 self-start rounded-full border border-gray-800 px-3 text-[14px] leading-5 text-gray-200 transition-colors duration-over hover:border-white/30 hover:text-white"
              data-testid="site-open-workspace"
            >
              <Maximize2 className="size-4" aria-hidden />
              Open the workspace
            </Link>
          </>
        ) : (
          <div
            className="flex flex-col items-start gap-4"
            onKeyDown={(e) => e.key === "Escape" && setOpen(false)}
            data-testid="site-panel-start"
          >
            <h2 className="text-[18px] leading-6 font-medium">{frame.name || "Site"}</h2>
            <p className="text-[15px] leading-[22px] text-gray-400">
              Put text, images and swatches in site frames, then start the site. Each frame becomes one section of the page; the preview and every version stay on this Mac.
            </p>
            <button
              type="button"
              onClick={() => void start()}
              disabled={creating}
              className={cn("inline-flex h-8 items-center gap-1.5 rounded-full bg-white px-3.5 text-[14px] leading-5 font-medium text-black transition-colors duration-over hover:bg-gray-200 disabled:opacity-50")}
              data-testid="site-start"
            >
              {creating ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Globe className="size-4" aria-hidden />}
              Start site
            </button>
            {error ? (
              <p role="alert" className="text-[14px] leading-5 text-red-300" data-testid="site-start-error">
                {error}
              </p>
            ) : null}
          </div>
        )}
        </div>
      </div>
    </section>
  );
}

export const Panel: MakerPanel | null = SitePanel;
