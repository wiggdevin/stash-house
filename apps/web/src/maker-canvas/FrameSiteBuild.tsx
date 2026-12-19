"use client";
import type { FrameNode } from "@stash/schema";
import type { ReactNode } from "react";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { ScopedIframe } from "@/lib/auth/scoped-tags";
import { isSitePageView } from "@stash/doc";
import { resolveFramePage, useSiteBinding, viewOwner } from "@/maker/site/binding";
import { CanvasPreview } from "@/maker/site/CanvasPreview";
import { previewUrl } from "@/maker/site/client";
import { useFrameBuiltView, useFramePage } from "@/maker/site/frame-view";

const NOTE = {
  unavailable: "Preview not available here. Open the site panel.",
  unreadable: "Preview could not load. Open the site panel.",
  "page-gone": "Page no longer available",
  "owner-gone": "Site owner unavailable",
  unbuilt: "Site not built yet",
} as const;
const MARK = {
  ready: "Build ready, source view",
  stale: "Build ready, source view (may be out of date)",
  unreadable: "Preview could not load",
} as const;
const BADGE = "pointer-events-none absolute top-2 right-2 rounded-full bg-black/70 px-2 py-0.5 text-[11px] whitespace-nowrap text-white";

export function FrameSiteBuild({ frame, makeId, canvasId, source, px, fallback, ownerOf }: {
  frame: FrameNode; makeId: string | null; canvasId: string | undefined; source: boolean; px: number; fallback: ReactNode;
  ownerOf: (frameId: string) => FrameNode | undefined;
}) {
  const { data, error, gone } = useSiteBinding(makeId);
  const stale = !!error && !gone;
  const builtView = useFrameBuiltView(frame.id);
  const framePage = useFramePage(frame.id);
  const google = useAgentCapabilities().authorityKey !== null;
  const chosen = google ? "index" : framePage;
  const badgeStyle = { transform: `scale(${px})`, transformOrigin: "top right" };
  if (source && !builtView) {
    const state = gone ? "unreadable" : data && data.rev >= 1 ? (stale ? "stale" : "ready") : null;
    return state ? <span data-testid={`maker-frame-source-mark-${frame.id}`} data-state={state} className={BADGE} style={badgeStyle}>{MARK[state]}</span> : null;
  }
  const cover = (body: ReactNode) =>
    source ? <div data-testid={`maker-frame-built-${frame.id}`} className="absolute inset-0" style={{ background: frame.background ?? "#fff" }}>{body}</div> : body;
  const note = (state: keyof typeof NOTE) => (
    <p data-testid={`maker-frame-site-state-${frame.id}`} data-state={state} className="pointer-events-none absolute inset-0 grid place-items-center p-4 text-center text-muted-foreground" style={{ fontSize: 13 * px }}>
      {NOTE[state]}
    </p>
  );
  const pageView = isSitePageView(frame);
  if (gone || (!data && error)) return cover(note(pageView ? "owner-gone" : "unreadable"));
  if (pageView && google && (!makeId || data)) return note("unavailable");
  if (pageView && !makeId) return note("owner-gone");
  if (pageView && data && data.rev < 1) return note(viewOwner(data, frame, canvasId, ownerOf) ? "unbuilt" : "owner-gone");
  if (!data || data.rev < 1 || !makeId) return source ? null : fallback;
  const shown = resolveFramePage(data, frame, canvasId, chosen, ownerOf);
  if ("problem" in shown || !canvasId) return cover(note("problem" in shown ? shown.problem : "unavailable"));
  const { page } = shown;
  const title = page.title || "Home";
  return cover(
    <>
      {google ? (
        <ScopedIframe
          data-testid={`maker-frame-site-${frame.id}`} src={previewUrl(makeId, data.rev, page.file)} title={`Site preview: ${title}`}
          sandbox="allow-scripts" referrerPolicy="no-referrer" tabIndex={-1} inert aria-hidden="true"
          className="absolute top-0 left-0 block border-0" style={{ width: frame.width, height: frame.height, pointerEvents: "none" }}
        />
      ) : (
        <CanvasPreview
          target={{ canvasId, frameId: frame.id, makeId, page: page.path, rev: data.rev, device: "desktop" }}
          file={page.file} title={`Site preview: ${title}`} width={frame.width} height={frame.height} testid={`maker-frame-site-${frame.id}`}
        />
      )}
      <span data-testid={`maker-frame-site-status-${frame.id}`} className="sr-only">{`Site preview: ${title}, revision ${data.rev}`}</span>
      {stale && <span data-testid={`maker-frame-site-stale-${frame.id}`} className={BADGE} style={badgeStyle}>Preview may be out of date</span>}
    </>,
  );
}
