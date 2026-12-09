"use client";
/**
 * The latest build of a site make, drawn inside its canvas frame (maker on canvas, slice 1; CONTRACT.md "Preview").
 * Mounted for a visible site frame with a make. Render-only, so the binding must be proved from what exists:
 * - A frame with layers (visible or hidden) is a source frame: its layers draw as before, plus a small mark once the
 *   make is built. The build never covers or replaces editable layers.
 * - A childless frame draws the build only when the state is this make's, on this canvas, for this frame (the
 *   makes table owns a make by canvas and frame) and the current rev has the index page with its canonical file.
 *   Anything else gets a named state; never another page.
 * - No make, rev 0 or a first load draw as before (`fallback`). A transient refetch failure keeps the last good
 *   build with a small "may be out of date" mark; a definitive one (the make is gone or forbidden) drops it for the
 *   unreadable state, so a deleted make never stays on screen.
 * The iframe is the frame's own size in world units (the canvas transform scales it), `sandbox="allow-scripts"`
 * without allow-same-origin, no pointer events, inert and hidden from assistive tech (the frame carries a text
 * status instead), no tab stop and no message handler: the frame keeps select, drag, resize, wheel and marquee.
 */
import type { FrameNode, SiteState } from "@stash/schema";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect } from "react";
import { ScopedIframe } from "@/lib/auth/scoped-tags";
import { previewUrl, SiteApiError } from "@/maker/site/client";
import { siteQuery } from "@/maker/site/useSite";

/** `pageFile("index")` in @stash/maker/site (not imported: that module is the server-side builder). */
const INDEX_FILE = "index.html";
/** Answers that mean the make is gone or not ours: the last build must not stay on screen. */
const GONE = new Set([401, 403, 404, 410]);
/**
 * When each make last answered "gone", per query client. The query keeps its old data after any error, so a later
 * transient error would bring a rejected build back. A build is admitted again only by a state answer newer than this.
 * Kept outside the component so it survives culling and remounts.
 */
const GONE_AT = new WeakMap<QueryClient, Map<string, number>>();

const NOTE = {
  unavailable: "Preview not available here. Open the site panel.",
  unreadable: "Preview could not load. Open the site panel.",
} as const;
const MARK = {
  ready: "Build ready, source view",
  stale: "Build ready, source view (may be out of date)",
  unreadable: "Preview could not load",
} as const;

export function FrameSiteBuild({
  frame,
  makeId,
  canvasId,
  source,
  px,
  fallback,
}: {
  frame: FrameNode;
  makeId: string;
  canvasId: string | undefined;
  source: boolean;
  px: number;
  fallback: ReactNode;
}) {
  const qc = useQueryClient();
  const { data, error, dataUpdatedAt, errorUpdatedAt } = useQuery(siteQuery(makeId));
  const goneNow = error instanceof SiteApiError && GONE.has(error.status);
  useEffect(() => {
    if (!goneNow) return;
    const seen = GONE_AT.get(qc) ?? new Map<string, number>();
    seen.set(makeId, errorUpdatedAt);
    GONE_AT.set(qc, seen);
  }, [qc, makeId, goneNow, errorUpdatedAt]);
  const gone = goneNow || (GONE_AT.get(qc)?.get(makeId) ?? -1) >= dataUpdatedAt;
  const stale = !!error && !gone;
  if (source) {
    if (gone) return <Mark testid={`maker-frame-source-mark-${frame.id}`} state="unreadable" px={px} />;
    return data && data.rev >= 1 ? <Mark testid={`maker-frame-source-mark-${frame.id}`} state={stale ? "stale" : "ready"} px={px} /> : null;
  }
  if (gone || (!data && error)) return <Note frame={frame} state="unreadable" px={px} />;
  if (!data || data.rev < 1) return fallback;
  const index = owns(data, makeId, canvasId, frame.id) ? data.pages.find((p) => p.path === "index") : undefined;
  if (!index || index.file !== INDEX_FILE) return <Note frame={frame} state="unavailable" px={px} />;
  const title = index.title || "Home";
  return (
    <>
      <ScopedIframe
        data-testid={`maker-frame-site-${frame.id}`}
        src={previewUrl(makeId, data.rev, index.file)}
        title={`Site preview: ${title}`}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        tabIndex={-1}
        inert
        aria-hidden="true"
        className="absolute top-0 left-0 block border-0"
        style={{ width: frame.width, height: frame.height, pointerEvents: "none" }}
      />
      <span data-testid={`maker-frame-site-status-${frame.id}`} className="sr-only">
        {`Site preview: ${title}, revision ${data.rev}`}
      </span>
      {stale ? (
        <span
          data-testid={`maker-frame-site-stale-${frame.id}`}
          className="pointer-events-none absolute top-2 right-2 rounded-full bg-black/70 px-2 py-0.5 text-[11px] whitespace-nowrap text-white"
          style={{ transform: `scale(${px})`, transformOrigin: "top right" }}
        >
          Preview may be out of date
        </span>
      ) : null}
    </>
  );
}

function owns(state: SiteState, makeId: string, canvasId: string | undefined, frameId: string): boolean {
  return state.makeId === makeId && canvasId !== undefined && state.canvasId === canvasId && state.frameId === frameId;
}

function Mark({ testid, state, px }: { testid: string; state: keyof typeof MARK; px: number }) {
  return (
    <span
      data-testid={testid}
      data-state={state}
      className="pointer-events-none absolute top-2 right-2 rounded-full bg-black/70 px-2 py-0.5 text-[11px] whitespace-nowrap text-white"
      style={{ transform: `scale(${px})`, transformOrigin: "top right" }}
    >
      {MARK[state]}
    </span>
  );
}

function Note({ frame, state, px }: { frame: FrameNode; state: keyof typeof NOTE; px: number }) {
  return (
    <p
      data-testid={`maker-frame-site-state-${frame.id}`}
      data-state={state}
      className="pointer-events-none absolute inset-0 grid place-items-center p-4 text-center text-muted-foreground"
      style={{ fontSize: 13 * px }}
    >
      {NOTE[state]}
    </p>
  );
}
