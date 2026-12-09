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
 * - Built (S2a, the frame bar's Source / Built, local view state): a source frame draws the build over its layers
 *   in an opaque cover; the layers stay in the document.
 * The iframe is the frame's own size in world units (the canvas transform scales it), `sandbox="allow-scripts"`
 * without allow-same-origin, no pointer events, inert and hidden from assistive tech (the frame carries a text
 * status instead), no tab stop and no message handler: the frame keeps select, drag, resize, wheel and marquee.
 * S2b: it shows the page chosen on the frame bar (frame-view.ts, else the home page), and it is the desktop view that
 * Interact can make the one active preview (CanvasPreview, interact.ts). In Google mode there is no site overlay and no
 * Interact: the frame keeps the S2a iframe exactly (home page, no view registration, no message to the frame).
 */
import type { FrameNode } from "@stash/schema";
import type { ReactNode } from "react";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { ScopedIframe } from "@/lib/auth/scoped-tags";
import { shownPage, useSiteBinding } from "@/maker/site/binding";
import { CanvasPreview } from "@/maker/site/CanvasPreview";
import { previewUrl } from "@/maker/site/client";
import { useFrameBuiltView, useFramePage } from "@/maker/site/frame-view";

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
  // A definitive refusal (the make is gone or not ours) drops the last build; see maker/site/binding.ts.
  const { data, error, gone } = useSiteBinding(makeId);
  const stale = !!error && !gone;
  const builtView = useFrameBuiltView(frame.id);
  const framePage = useFramePage(frame.id);
  const google = useAgentCapabilities().authorityKey !== null;
  const chosen = google ? "index" : framePage;
  if (source && !builtView) {
    if (gone) return <Mark testid={`maker-frame-source-mark-${frame.id}`} state="unreadable" px={px} />;
    return data && data.rev >= 1 ? <Mark testid={`maker-frame-source-mark-${frame.id}`} state={stale ? "stale" : "ready"} px={px} /> : null;
  }
  // Built over a source frame (S2a, chosen on the frame bar): an opaque cover that takes the pointer, so a press
  // selects the frame, never a layer hidden under the build. The layers stay in the document.
  const cover = (body: ReactNode) =>
    source ? (
      <div data-testid={`maker-frame-built-${frame.id}`} className="absolute inset-0" style={{ background: frame.background ?? "#fff" }}>
        {body}
      </div>
    ) : (
      body
    );
  if (gone || (!data && error)) return cover(<Note frame={frame} state="unreadable" px={px} />);
  if (!data || data.rev < 1) return source ? null : fallback;
  const page = shownPage(data, makeId, canvasId, frame.id, chosen);
  if (!page || !canvasId) return cover(<Note frame={frame} state="unavailable" px={px} />);
  const title = page.title || "Home";
  return cover(
    <>
      {google ? (
        <ScopedIframe
          data-testid={`maker-frame-site-${frame.id}`}
          src={previewUrl(makeId, data.rev, page.file)}
          title={`Site preview: ${title}`}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          tabIndex={-1}
          inert
          aria-hidden="true"
          className="absolute top-0 left-0 block border-0"
          style={{ width: frame.width, height: frame.height, pointerEvents: "none" }}
        />
      ) : (
        <CanvasPreview
          target={{ canvasId, frameId: frame.id, makeId, page: page.path, rev: data.rev, device: "desktop" }}
          file={page.file}
          title={`Site preview: ${title}`}
          width={frame.width}
          height={frame.height}
          testid={`maker-frame-site-${frame.id}`}
        />
      )}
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
    </>,
  );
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
