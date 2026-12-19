"use client";
import { getFrame, isSitePageView, listFrames } from "@stash/doc";
import { MOTION_DEFAULTS, type FrameNode, type MotionRenderRef, type NativeNode, type SiteState } from "@stash/schema";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Maximize, Pause, Play, RotateCcw, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal, flushSync } from "react-dom";
import type { Doc } from "yjs";
import { ScopedIframe, ScopedVideo } from "@/lib/auth/scoped-tags";
import { useFocusTrap } from "@/library/focus-trap";
import { useHotkeyScope } from "@/library/hotkeys";
import { focusRing, IconButton, Segmented } from "../clip/ui";
import { NO_FILL_CANVAS } from "../node-css";
import { resolveFramePage, siteGone } from "../site/binding";
import { previewUrl, siteApi } from "../site/client";
import { siteQuery } from "../site/useSite";
import { readMotionRender, type MotionRenderState } from "./api";
import { PosedNode } from "./overlay";
import { MotionPlayer, motionPlayer, usePlayerView } from "./player";

type Live = { doc: Doc; canvasId: string; frame: FrameNode; kids: NativeNode[] };
type Film = Pick<NonNullable<MotionRenderState["output"]>, "url" | "width" | "height">;
type Source = Live | Film | { canvasId: string; render: MotionRenderRef };
type Destination = { frameId: string; makeId: string; rev: number; path: string; file: string; label: string };

const siteOwners = (doc: Doc) => listFrames(doc).filter((f) => f.makeType === "site" && f.makeId && !isSitePageView(f));
const viewport = () => ({ w: window.innerWidth, h: window.innerHeight });
const bar = "absolute left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full bg-gray-950/95 p-1 text-xs text-gray-200 ring-1 ring-white/10";
const destination = (state: SiteState, frame: FrameNode, canvasId: string, path: string): Destination | null => {
  const result = resolveFramePage(state, frame, canvasId, path, () => undefined);
  return "page" in result && result.page.path === path ? { frameId: frame.id, makeId: state.makeId, rev: state.rev, path, file: result.page.file, label: `${frame.name} · ${result.page.title || path}` } : null;
};

export function MotionFullscreen({ source }: { source: Source }) {
  const [opened, setOpened] = useState<Source | null>(null);
  const [root, opener] = [useRef<HTMLDivElement>(null), useRef<HTMLButtonElement>(null)];
  const close = useCallback(() => setOpened(null), []);
  const show = (button: HTMLButtonElement) => { opener.current = button; flushSync(() => setOpened(source)); void root.current?.requestFullscreen?.().catch(() => {}); };
  return (
    <>
      {"render" in source
        ? <button type="button" onClick={(e) => show(e.currentTarget)} className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-gray-800 px-3 font-medium text-white hover:bg-gray-700 max-sm:h-11"><Play className="size-3.5" aria-hidden /> Play</button>
        : <IconButton label={"frame" in source ? "Play motion full screen" : "Play MP4 full screen"} onClick={(e) => show(e.currentTarget)}><Maximize className="size-4" aria-hidden /></IconButton>}
      {opened && createPortal(<Preview source={opened} root={root} opener={opener} close={close} />, document.body)}
    </>
  );
}

function PageChoice({ frames, canvasId, chosen, choose }: { frames: FrameNode[]; canvasId: string; chosen: Destination | null; choose(page: Destination | null): void }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const qc = useQueryClient();
  const pages = useQueries({ queries: frames.map((f) => siteQuery(f.makeId!)) }).flatMap(({ data }, i) => {
    const frame = frames[i]!;
    return !data || siteGone(qc, frame.makeId!) ? [] : data.pages.flatMap((p) => destination(data, frame, canvasId, p.path) ?? []);
  });
  if (!pages.length && !chosen) return null;
  return (
    <div onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setOpen(false)} onKeyDown={(e) => { if (open && e.key === "Escape") { e.stopPropagation(); setOpen(false); trigger.current?.focus(); } }}>
      <button type="button" ref={trigger} aria-label="Then show page" aria-expanded={open} data-testid="motion-then-page" className={`flex h-8 max-w-[min(14rem,calc(100vw-13rem))] items-center gap-1 rounded-full bg-gray-800 px-3 hover:bg-gray-700 max-sm:h-11 pointer-coarse:h-11 ${focusRing}`} onClick={() => setOpen(!open)}>
        <span className="truncate">{chosen?.label ?? "Then show page"}</span><ChevronDown className="size-3 shrink-0" aria-hidden />
      </button>
      {open && (
        <div className="absolute top-full left-1/2 mt-2 max-h-[55dvh] w-[min(18rem,92vw)] -translate-x-1/2 overflow-auto rounded-2xl bg-gray-950 p-1.5 shadow-xl ring-1 ring-white/10">
          <p className="px-2.5 py-2 text-gray-400">Preview the handoff · This session only</p>
          {[null, ...pages].map((page) => (
            <button type="button" key={page ? page.makeId + page.path : "none"} data-testid={page ? `motion-page-${page.makeId}-${page.path}` : "motion-page-none"} aria-pressed={page?.makeId === chosen?.makeId && page?.path === chosen?.path && page?.rev === chosen?.rev} className={`group flex min-h-8 w-full items-center justify-between gap-2 rounded-[10px] px-2.5 py-1.5 text-left text-sm hover:bg-gray-900 aria-pressed:bg-gray-800 max-sm:min-h-11 pointer-coarse:min-h-11 ${focusRing}`} onClick={() => { setOpen(false); trigger.current?.focus(); choose(page); }}>
              <span className="break-all">{page?.label ?? "Motion only"}</span><Check aria-hidden className="hidden size-4 shrink-0 group-aria-pressed:block" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function HandoffPage({ doc, canvasId, page }: { doc: Doc; canvasId: string; page: Destination }) {
  const [status, setStatus] = useState<"checking" | "loading" | "ready" | "failed">("checking");
  const started = useRef(0);
  const url = previewUrl(page.makeId, page.rev, page.file);
  useEffect(() => {
    if (status !== "checking") return;
    const ac = new AbortController();
    Promise.all([siteApi.state(page.makeId), fetch(url, { method: "HEAD", signal: ac.signal })])
      .then(([state, res]) => {
        if (ac.signal.aborted) return;
        const frame = getFrame(doc, page.frameId);
        const valid = frame?.makeType === "site" && !isSitePageView(frame) && frame.makeId === page.makeId && destination(state, frame, canvasId, page.path);
        started.current = performance.now();
        setStatus(valid && res.ok && res.headers.get("content-type")?.startsWith("text/html") ? "loading" : "failed");
      }).catch(() => !ac.signal.aborted && setStatus("failed"));
    return () => ac.abort();
  }, [canvasId, doc, page, status, url]);
  useEffect(() => {
    if (status === "ready" || status === "failed") return;
    const timer = window.setTimeout(() => setStatus("failed"), 15000);
    return () => window.clearTimeout(timer);
  }, [status]);
  if (status === "failed") return <p role="alert" className="absolute inset-0 grid place-items-center bg-black">This page is unavailable</p>;
  if (status === "checking") return <span role="status" className="sr-only">Loading page…</span>;
  return (
    <ScopedIframe src={url} title={page.label} sandbox="allow-scripts" referrerPolicy="no-referrer" tabIndex={-1} inert data-testid="motion-site-page" onError={() => setStatus("failed")} onLoad={(e) => {
      const entries = performance.getEntriesByName?.(e.currentTarget.src, "resource") as PerformanceResourceTiming[] | undefined;
      const code = entries?.findLast((r) => r.initiatorType === "iframe" && r.startTime >= started.current)?.responseStatus;
      setStatus(code === 0 || (code !== undefined && code >= 400) ? "failed" : "ready");
    }} className={`pointer-events-none absolute inset-0 size-full border-0 bg-white ${status === "ready" ? "" : "invisible"}`} />
  );
}

function Preview({ source, root, opener, close }: { source: Source; root: RefObject<HTMLDivElement | null>; opener: RefObject<HTMLButtonElement | null>; close(): void }) {
  const [vp, setVp] = useState(viewport);
  const [size, setSize] = useState<"Fit" | "1:1" | null>(null);
  const [film, setFilm] = useState<Film | null>("url" in source ? source : null);
  const [failed, setFailed] = useState("url" in source && (!source.width || !source.height));
  const live = "frame" in source ? source : null;
  const [player] = useState(() => new MotionPlayer());
  const [page, setPage] = useState<Destination | null>(null);
  const [showPage, setShowPage] = useState(false);
  const owners = live ? siteOwners(live.doc) : [];
  const video = useRef<HTMLVideoElement>(null);
  useFocusTrap(root, true, opener);
  useHotkeyScope("motion-preview", { blocking: true });

  useEffect(() => {
    if (!("render" in source)) return;
    let current = true;
    readMotionRender(source.canvasId, source.render).then((o) => current && setFilm(o), () => current && setFailed(true));
    return () => { current = false; };
  }, [source]);
  useLayoutEffect(() => {
    const canvas = motionPlayer(); const resume = canvas.state?.playing; canvas.pause(); const paused = canvas.state;
    if (live) { player.open(live.canvasId, live.frame.id, live.frame.durationS ?? MOTION_DEFAULTS.durationS); player.setLoop(paused?.loop ?? false); player.play(); }
    return () => { player.close(); if (resume && canvas.state === paused) canvas.play(); };
  }, [live, player]);
  useEffect(() => {
    const el = root.current; const resize = () => setVp(viewport()); let prev = document.fullscreenElement;
    const changed = () => { if (el && prev === el && !document.fullscreenElement) close(); prev = document.fullscreenElement; };
    window.addEventListener("resize", resize); document.addEventListener("fullscreenchange", changed);
    return () => { window.removeEventListener("resize", resize); document.removeEventListener("fullscreenchange", changed); if (el && document.fullscreenElement === el) void document.exitFullscreen().catch(() => {}); };
  }, [root, close]);
  useLayoutEffect(() => { if (!page) return; player.onEnded = () => setShowPage(true); return () => { player.onEnded = undefined; }; }, [page, player]);
  useLayoutEffect(() => { if (showPage) root.current?.focus({ preventScroll: true }); }, [showPage, root]);

  const [width, height] = [live?.frame.width ?? film?.width, live?.frame.height ?? film?.height];
  const fit = width && height ? Math.min(vp.w / width, (page ? vp.h : Math.max(1, vp.h - 128)) / height) : 1;
  const mode = size ?? (fit < 1 ? "Fit" : "1:1");
  const scale = page || mode === "Fit" ? fit : 1;
  const replay = () => {
    if (live) { setShowPage(false); player.open(live.canvasId, live.frame.id, live.frame.durationS ?? MOTION_DEFAULTS.durationS, 0); player.play(); }
    else if (video.current) { video.current.currentTime = 0; void video.current.play().catch(() => {}); }
  };
  return (
    <div ref={root} role="dialog" aria-modal="true" aria-label="Motion preview" tabIndex={-1} data-hotkey-boundary className="fixed inset-0 z-[100] grid place-items-center overflow-hidden bg-black text-white outline-none" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); close(); } }}>
      {failed ? <p role="alert">This MP4 is unavailable.</p> : width && height ? (
        <div className="absolute inset-0 flex overflow-auto overscroll-contain">
          <div className="relative m-auto shrink-0 overflow-hidden" style={{ width: width * scale, height: height * scale }}>
            {live ? (
              <div data-testid="motion-stage" className="absolute top-0 left-0 origin-top-left overflow-hidden" style={{ width, height, transform: `scale(${scale})`, background: live.frame.background ?? NO_FILL_CANVAS }}>
                {live.kids.map((node) => <PosedNode key={node.id} mini frame={live.frame} node={node} player={player} />)}
              </div>
            ) : film && <ScopedVideo ref={video} src={film.url} aria-label="Rendered MP4" className="size-full" playsInline controls autoPlay={!player.reducedMotion} onError={() => setFailed(true)} />}
          </div>
        </div>
      ) : <p role="status">Loading MP4…</p>}
      {live && page && showPage && <HandoffPage doc={live.doc} canvasId={live.canvasId} page={page} />}
      <div className={bar + " group top-3 w-max max-w-full"}>
        {!failed && width && height && (
          <>
            {showPage ? <span className="max-w-[60vw] truncate px-3">Page preview<span className="max-sm:sr-only"> · {page?.label}</span></span> : (
              <>
                <span className="px-2 whitespace-nowrap tabular-nums max-sm:group-has-[[aria-expanded]]:hidden">{width} × {height}</span>
                {!page && <Segmented label="Preview size" testId="motion-size" value={mode} onChange={setSize} options={[{ label: "Fit", value: "Fit" }, { label: "1:1", value: "1:1" }]} />}
                {live && (owners.length > 0 || page) && <PageChoice canvasId={live.canvasId} frames={owners} chosen={page} choose={(next) => { setPage(next); player.setLoop(next ? false : motionPlayer().state?.loop ?? false); if (next) replay(); }} />}
              </>
            )}
            {page && player.reducedMotion && <button type="button" data-testid="motion-show-page" onClick={() => { if (showPage) player.seek(0); setShowPage(!showPage); }} className="h-8 rounded-full bg-white px-3 whitespace-nowrap text-gray-950 max-sm:h-11 pointer-coarse:h-11">{showPage ? "Hide page" : "Show page"}</button>}
            <IconButton label="Replay" disabled={!!live && player.reducedMotion} onClick={replay}><RotateCcw className="size-4" /></IconButton>
          </>
        )}
        <IconButton label="Close preview" onClick={close}><X className="size-4" /></IconButton>
      </div>
      {live && !showPage && <LiveControls player={player} />}
    </div>
  );
}

function LiveControls({ player }: { player: MotionPlayer }) {
  const view = usePlayerView(player);
  const [time, scrub] = [useRef<HTMLSpanElement>(null), useRef<HTMLInputElement>(null)];
  useEffect(() => player.onTime((t) => { if (time.current) time.current.textContent = t.toFixed(2); if (scrub.current) scrub.current.value = String(t); }), [player]);
  return (
    <div className={bar + " bottom-3 w-[min(28rem,94vw)] gap-3 pr-4"}>
      <IconButton label={view?.playing ? "Pause" : "Play"} disabled={player.reducedMotion} onClick={() => player.toggle()}>{view?.playing ? <Pause className="size-4" /> : <Play className="size-4" />}</IconButton>
      {player.reducedMotion && <span className="absolute bottom-full mb-2 rounded-full bg-gray-950 px-3 py-1">Reduced motion is on. Drag the timeline to preview.</span>}
      <input type="range" aria-label="Time" ref={scrub} min={0} max={view?.durationS} step={0.001} defaultValue={0} className="h-8 min-w-0 flex-1 cursor-pointer accent-white max-sm:h-11" onInput={(e) => player.seek(e.currentTarget.valueAsNumber)} />
      <span className="whitespace-nowrap tabular-nums"><span ref={time}>0.00</span> / {view?.durationS.toFixed(2)} s</span>
    </div>
  );
}
