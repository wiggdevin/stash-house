"use client";
import { getFrame, isSitePageView, listFrames } from "@stash/doc";
import type { FrameNode, SiteState } from "@stash/schema";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Doc } from "yjs";
import { ScopedIframe } from "@/lib/auth/scoped-tags";
import { focusRing } from "../clip/ui";
import { resolveFramePage, siteGone } from "../site/binding";
import { previewUrl, siteApi } from "../site/client";
import { siteQuery } from "../site/useSite";

export type Destination = { frameId: string; makeId: string; rev: number; path: string; file: string; label: string };
type Canvas = { doc: Doc; canvasId: string };

/** List an owner's pages once, even when it also has individual page views on the canvas. */
export function siteOwners(doc: Doc) {
  return listFrames(doc).filter(f => f.makeType === "site" && f.makeId && !isSitePageView(f));
}

function destination(state: SiteState, frame: FrameNode, canvasId: string, path: string): Destination | null {
  const result = resolveFramePage(state, frame, canvasId, path, () => undefined);
  // An owner falls back to Home in the editor. Never substitute it for a missing pinned page.
  if (!("page" in result) || result.page.path !== path) return null;
  return { frameId: frame.id, makeId: state.makeId, rev: state.rev, path, file: result.page.file,
    label: `${frame.name} · ${result.page.title || path}` };
}

export function PageChoice({ frames, canvasId, chosen, choose }: {
  frames: FrameNode[]; canvasId: string; chosen: Destination | null; choose(page: Destination | null): void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const qc = useQueryClient();
  const queries = useQueries({ queries: frames.map(f => siteQuery(f.makeId!)) });
  const pages = queries.flatMap(({ data }, i) => {
    const frame = frames[i]!;
    if (!data || siteGone(qc, frame.makeId!)) return [];
    return data.pages.flatMap(p => destination(data, frame, canvasId, p.path) ?? []);
  });
  if (!pages.length && !chosen) return null;
  return (
    <div onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}
      onKeyDown={e => {
        if (open && e.key === "Escape") {
          e.stopPropagation();
          setOpen(false);
          trigger.current?.focus();
        }
      }}>
      <button type="button" ref={trigger} aria-label="Then show page" aria-expanded={open} data-testid="motion-then-page"
        className={`flex h-8 max-w-[min(14rem,calc(100vw-13rem))] items-center gap-1 rounded-full bg-gray-800 px-3 hover:bg-gray-700 max-sm:h-11 pointer-coarse:h-11 ${focusRing}`}
        onClick={() => setOpen(!open)}>
        <span className="truncate">{chosen?.label ?? "Then show page"}</span><ChevronDown className="size-3 shrink-0" aria-hidden />
      </button>
      {open && <div className="absolute top-full left-1/2 mt-2 max-h-[55dvh] w-[min(18rem,92vw)] -translate-x-1/2 overflow-auto rounded-2xl bg-gray-950 p-1.5 shadow-xl ring-1 ring-white/10">
        <p className="px-2.5 py-2 text-gray-400">Preview the handoff · This session only</p>
        {[null, ...pages].map(page => (
          <button type="button" key={page ? page.makeId + page.path : "none"} data-testid={page ? `motion-page-${page.makeId}-${page.path}` : "motion-page-none"}
            aria-pressed={page?.makeId === chosen?.makeId && page?.path === chosen?.path && page?.rev === chosen?.rev}
            className={`group flex min-h-8 w-full items-center justify-between gap-2 rounded-[10px] px-2.5 py-1.5 text-left text-sm hover:bg-gray-900 aria-pressed:bg-gray-800 max-sm:min-h-11 pointer-coarse:min-h-11 ${focusRing}`}
            onClick={() => { setOpen(false); trigger.current?.focus(); choose(page); }}>
            <span className="break-all">{page?.label ?? "Motion only"}</span>
            <Check aria-hidden className="hidden size-4 shrink-0 group-aria-pressed:block" />
          </button>
        ))}
      </div>}
    </div>
  );
}

/** A passive view, deliberately never registered with canvas Interact or its highlight/selection listeners. */
export function HandoffPage({ doc, canvasId, page }: Canvas & { page: Destination }) {
  const [status, setStatus] = useState<"checking" | "loading" | "ready" | "failed">("checking");
  const started = useRef(0);
  const url = previewUrl(page.makeId, page.rev, page.file);
  useEffect(() => {
    if (status !== "checking") return;
    const controller = new AbortController();
    const { signal } = controller;
    // The sandbox is opaque and iframe load fires even on HTTP errors. Check the pinned file and current membership.
    Promise.all([siteApi.state(page.makeId), fetch(url, { method: "HEAD", signal })]).then(([state, res]) => {
      if (signal.aborted) return;
      const frame = getFrame(doc, page.frameId);
      const valid = frame?.makeType === "site" && !isSitePageView(frame) && frame.makeId === page.makeId
        && destination(state, frame, canvasId, page.path);
      started.current = performance.now();
      setStatus(valid && res.ok && res.headers.get("content-type")?.startsWith("text/html") ? "loading" : "failed");
    }).catch(() => { if (!signal.aborted) setStatus("failed"); });
    return () => controller.abort();
  }, [canvasId, doc, page, status, url]);

  useEffect(() => {
    if (status === "ready" || status === "failed") return;
    const timer = window.setTimeout(() => setStatus("failed"), 15000);
    return () => window.clearTimeout(timer);
  }, [status]);

  const loaded = (el: HTMLIFrameElement) => {
    // A navigation can still fail after HEAD. Check this iframe's own response when Resource Timing exposes it.
    const entries = performance.getEntriesByName?.(el.src, "resource") as PerformanceResourceTiming[] | undefined;
    const code = entries?.findLast(e => e.initiatorType === "iframe" && e.startTime >= started.current)?.responseStatus;
    setStatus(code === 0 || (code !== undefined && code >= 400) ? "failed" : "ready");
  };

  if (status === "failed") return <p role="alert" className="absolute inset-0 grid place-items-center bg-black">This page is unavailable</p>;
  if (status === "checking") return <span role="status" className="sr-only">Loading page…</span>;
  return <ScopedIframe src={url} title={page.label} sandbox="allow-scripts" referrerPolicy="no-referrer"
    tabIndex={-1} inert data-testid="motion-site-page" onLoad={e => loaded(e.currentTarget)} onError={() => setStatus("failed")}
    className={`pointer-events-none absolute inset-0 size-full border-0 bg-white ${status === "ready" ? "" : "invisible"}`} />;
}
