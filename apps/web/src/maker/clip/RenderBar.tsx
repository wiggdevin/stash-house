"use client";
import { ScopedAnchor, ScopedVideo } from "@/lib/auth/scoped-tags";
/**
 * Render bar (Maker-E): the render action in the tile Save pill style (off-white pill, dark text, 32px in panels); while
 * a job runs the pill fills with its progress and a cancel button sits beside it. The newest MP4 plays inline.
 */
import { isRenderActive } from "@stash/schema";
import { Download, Loader2, X } from "lucide-react";
import type { ClipController, ClipView } from "./controller";
import { formatTime } from "./timeline-edit";
import { IconButton, Section, focusRing } from "./ui";
import { FootBar } from "@/maker-canvas/panel-slot";
import type * as Y from "yjs";

const mb = (b: number) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

export function RenderBar({ doc, c, view, totalS, blocked }: { doc: Y.Doc; c: ClipController; view: ClipView; totalS: number; blocked: string | null }) {
  const job = view.job;
  const active = isRenderActive(job);
  const pct = Math.round((job?.progress ?? 0) * 100);
  const failed = job?.status === "failed" ? job.error : null;
  const out = view.output;
  return (
    <FootBar doc={doc} inPlace="sticky bottom-0 z-10" className="flex flex-col gap-2 border-t border-white/[0.06] bg-[#151515] px-4 py-3" data-testid="clip-render">
      <div className="flex items-center gap-2">
        {view.renderStatus ? (
          <button type="button" data-testid="clip-render-check" disabled={view.renderStatus === "checking"} onClick={() => void c.checkRenderStatus()} className={`h-8 max-sm:h-11 flex-1 rounded-full bg-white/10 px-3.5 text-sm font-medium text-white disabled:opacity-40 ${focusRing}`}>
            {view.renderStatus === "checking" ? "Checking status…" : "Check status"}
          </button>
        ) : active ? (
          <>
            <div
              role="progressbar"
              aria-label="Render progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
              data-testid="clip-render-progress"
              className="relative flex h-8 max-sm:h-11 flex-1 items-center overflow-hidden rounded-full bg-white/10 px-3.5 text-sm font-medium text-white"
            >
              <span className="absolute inset-y-0 left-0 bg-[#fdfdfd] transition-[width] duration-300 ease-out" style={{ width: `${Math.max(4, pct)}%` }} />
              <span className="relative flex items-center gap-1.5 mix-blend-difference">
                <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
                {job?.status === "queued" ? "Starting render" : `Rendering ${pct}%`}
              </span>
            </div>
            <IconButton label="Cancel render" data-testid="clip-render-cancel" onClick={() => void c.cancel()}>
              <X className="size-4" aria-hidden />
            </IconButton>
          </>
        ) : (
          <button
            type="button"
            data-testid="clip-render-start"
            disabled={!!blocked || view.save === "conflict"}
            onClick={() => void c.render()}
            className={`h-8 max-sm:h-11 flex-1 rounded-full bg-[#fdfdfd] px-3.5 text-sm font-medium text-[#0e0e0e] transition-opacity duration-150 hover:bg-white disabled:opacity-40 ${focusRing}`}
          >
            {out ? "Render again" : "Render MP4"} <span className="text-[#0e0e0e]/55 tabular-nums">· {formatTime(totalS)}</span>
          </button>
        )}
      </div>
      {blocked && !active ? (
        <p className="text-xs text-gray-400" data-testid="clip-render-blocked">
          {blocked}
        </p>
      ) : null}
      {view.renderStatus === "unknown" || view.renderError || failed ? (
        <p role="alert" className="text-xs text-destructive" data-testid="clip-render-error">
          {view.renderStatus === "unknown" ? "The render status is unavailable." : view.renderError ?? `Render failed: ${failed}`}
        </p>
      ) : null}
    </FootBar>
  );
}

/** The newest MP4: plays inline, with its size and a download link. Says so when it is older than the edits. */
export function OutputSection({ view }: { view: ClipView }) {
  const out = view.output;
  if (!out) return null;
  return (
    <Section title="Latest render">
      <div className="flex flex-col gap-2" data-testid="clip-output">
        <ScopedVideo src={out.url} controls playsInline preload="metadata" className="max-h-48 w-full rounded-[10px] bg-black" aria-label="Rendered clip" data-testid="clip-output-video" />
        <div className="flex items-center justify-between text-xs text-gray-400">
          <span className="tabular-nums">
            {out.width}×{out.height} · {mb(out.bytes)}
            {out.rev < view.rev ? <span className="ml-1.5 text-amber-300/90" data-testid="clip-output-stale">older than your edits</span> : null}
          </span>
          <ScopedAnchor href={out.url} download className={`flex items-center gap-1 rounded-full px-2 py-1 text-gray-200 hover:bg-white/10 ${focusRing}`} data-testid="clip-output-download">
            <Download className="size-3.5" aria-hidden /> Download
          </ScopedAnchor>
        </div>
      </div>
    </Section>
  );
}
