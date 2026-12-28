"use client";
import type { FrameNode, NativeNode } from "@stash/schema";
import { ChevronLeft, RotateCcw, X } from "lucide-react";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { REDUCED, SHEET } from "@/agent-ui/dock/motion";
import { cn } from "@/lib/cn";
import { useFocusTrap } from "@/library/focus-trap";
import { frameDecor } from "@/maker-canvas/frame-decor";
import { Button, IconButton } from "@/ui";
import { useViewport } from "../clip/ui";
import { NO_FILL_CANVAS } from "../node-css";
import { hotspotsOf, screensOf } from "./flow";
import { appPlayer, type PlayView } from "./player-store";
import { ScreenView } from "./screen";

export const FLASH_MS = 650;
const BAR_H = 56;
const liveHistory = (h: readonly string[], screens: readonly FrameNode[]) => h.filter((id) => screens.some((f) => f.id === id)).filter((id, i, kept) => id !== kept[i - 1]);

export function FlowPlayer({ view, frames, childrenOf }: { view: PlayView; frames: readonly FrameNode[]; childrenOf: ReadonlyMap<string, readonly NativeNode[]> }) {
  const screens = useMemo(() => screensOf(frames, view.makeId), [frames, view.makeId]), byId = useMemo(() => new Map(frames.map((f) => [f.id, f])), [frames]);
  const start = screens.find((f) => f.id === view.startFrameId) ?? screens[0], [history, setHistory] = useState<string[]>(() => (start ? [start.id] : []));
  const [dir, setDir] = useState<1 | -1>(1), [flash, setFlash] = useState(0), vp = useViewport(), reduce = useReducedMotion() ?? false, ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref);
  const live = liveHistory(history, screens), currentId = live.at(-1) ?? start?.id, current = currentId ? byId.get(currentId) : undefined;
  useEffect(() => { if (!start) appPlayer.close(); }, [start]);
  const go = useCallback((frameId: string, d: 1 | -1) => {
    setDir(d);
    setHistory((h) => { const kept = liveHistory(h, screens), now = kept.length || !start ? kept : [start.id]; return d === 1 ? [...now, frameId] : now.length > 1 ? now.slice(0, -1) : now; });
  }, [screens, start]);
  const back = useCallback(() => { if (live.length > 1) go(live.at(-2)!, -1); }, [live, go]);
  const restart = useCallback(() => { if (start && (live.length !== 1 || live[0] !== start.id)) { setDir(-1); setHistory([start.id]); } }, [start, live]);
  useLayoutEffect(() => { ref.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => { const el = ref.current, active = document.activeElement as HTMLButtonElement | null; if (el && (!el.contains(active) || active?.disabled)) el.focus({ preventScroll: true }); }, [currentId, live.length]);
  useEffect(() => { if (!flash) return; const t = setTimeout(() => setFlash(0), FLASH_MS); return () => clearTimeout(t); }, [flash]);
  if (!current || !start) return null;
  const decor = frameDecor(current) ?? { radius: 0, bezel: 0, safeTop: 0, safeBottom: 0 }, pad = vp.w <= 640 ? 12 : 24;
  const outerW = current.width + decor.bezel * 2, outerH = current.height + decor.bezel * 2, scale = Math.min(1, (vp.w - pad * 2) / outerW, (vp.h - BAR_H - pad * 2) / outerH);
  const kids = childrenOf.get(current.id) ?? [], spots = hotspotsOf(byId, current, kids), page = screens.findIndex((f) => f.id === current.id);
  const onMiss = (e: ReactMouseEvent) => { if (!(e.target as HTMLElement).closest("[data-hotspot]")) setFlash((n) => n + 1); };
  return createPortal(
    <motion.div ref={ref} role="dialog" aria-modal="true" aria-label={`Play flow: ${start.name}`} tabIndex={-1} data-testid="app-player" data-hotkey-boundary className="fixed inset-0 z-[70] flex flex-col items-center bg-black/85 outline-none backdrop-blur-sm" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={reduce ? REDUCED : { duration: 0.16, ease: "linear" }} onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()} onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") { e.preventDefault(); appPlayer.close(); } else if (e.key === "ArrowLeft" || e.key === "Backspace") { e.preventDefault(); back(); } }}>
      <div className="grid w-full max-w-[720px] shrink-0 grid-cols-[1fr_minmax(0,auto)_1fr] items-center gap-2 px-3" style={{ height: BAR_H }}>
        <IconButton icon={ChevronLeft} data-testid="app-player-back" label="Back" disabled={live.length < 2} onClick={back} />
        <p className="min-w-0 truncate text-center text-xs text-muted-foreground" aria-live="polite"><span className="font-medium text-foreground">{current.name}</span><span className="ml-1.5 tabular-nums">{page + 1} of {screens.length}</span></p>
        <div className="flex justify-end">
          <IconButton icon={RotateCcw} data-testid="app-player-restart" label="Restart from the first screen" disabled={current.id === start.id && live.length < 2} onClick={restart} />
          <IconButton icon={X} data-testid="app-player-close" label="Close player" onClick={() => appPlayer.close()} />
        </div>
      </div>
      <div className="grid min-h-0 w-full flex-1 place-items-center">
        <div data-testid="app-player-device" className="relative" style={{ width: outerW * scale, height: outerH * scale }}>
          <div className="absolute top-0 left-0 origin-top-left shadow-2xl ring-1 ring-gray-800/80" style={{ width: outerW, height: outerH, transform: `scale(${scale})`, padding: decor.bezel, borderRadius: decor.radius + decor.bezel, background: "#0b0b0c" }}>
            <div className="relative size-full overflow-hidden" style={{ borderRadius: decor.radius, background: current.background ?? NO_FILL_CANVAS }} onClick={onMiss}>
              <AnimatePresence initial={false} custom={dir}>
                <PlayerScreen key={current.id} frame={current} kids={kids} width={current.width} reduce={reduce} dir={dir}>
                  {spots.map((s) => {
                    const to = byId.get(kids.find((k) => k.id === s.nodeId)?.linkTo ?? "");
                    return <Button key={s.nodeId} variant="quiet" data-hotspot={s.nodeId} data-testid={`app-player-hotspot-${s.nodeId}`} aria-label={`Go to ${to?.name ?? "the next screen"}`} className="absolute min-h-0 min-w-0 cursor-pointer rounded-[inherit] p-0 focus-visible:ring-2 focus-visible:ring-brand focus-visible:outline-none max-sm:min-h-0 pointer-coarse:min-h-0 actionable:hover:bg-transparent" style={s.box} onClick={(e) => { e.stopPropagation(); if (to) go(to.id, 1); }} />;
                  })}
                </PlayerScreen>
              </AnimatePresence>
              {flash > 0 && (
                <div key={flash} data-testid="app-player-flash" aria-hidden className="pointer-events-none absolute inset-0">
                  {spots.map((s) => <motion.div key={s.nodeId} className="absolute bg-brand/28 ring-2 ring-brand" style={s.box} initial={{ opacity: 0 }} animate={{ opacity: [0, 1, 1, 0] }} transition={{ duration: FLASH_MS / 1000, times: [0, 0.15, 0.6, 1], ease: "linear" }} />)}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
      {spots.length === 0
        ? <p className="px-2 pb-4 text-center text-xs text-muted-foreground max-sm:pb-1" data-testid="app-player-dead-end">No links on this screen. Drag from a layer to add one.</p>
        : <p className="pb-4 text-xs text-muted-foreground max-sm:sr-only">Click a linked layer. Esc closes.</p>}
    </motion.div>,
    document.body,
  );
}

function PlayerScreen({ frame, kids, width, reduce, dir, children }: { frame: FrameNode; kids: readonly NativeNode[]; width: number; reduce: boolean; dir: 1 | -1; children: ReactNode }) {
  const present = useIsPresent();
  const variants = reduce
    ? { enter: { opacity: 0, x: 0 }, center: { opacity: 1, x: 0 }, exit: { opacity: 0, x: 0 } }
    : { enter: (d: 1 | -1) => ({ x: d === 1 ? width : -width * 0.3, opacity: 1 }), center: { x: 0, opacity: 1 }, exit: (d: 1 | -1) => ({ x: d === 1 ? -width * 0.3 : width, opacity: 1 }) };
  return (
    <motion.div data-testid={present ? "app-player-screen" : "app-player-screen-leaving"} data-frame-id={frame.id} className={cn("absolute inset-0", !reduce && "shadow-2xl")} style={{ zIndex: present ? (dir === 1 ? 2 : 1) : dir === 1 ? 1 : 2 }} custom={dir} variants={variants} initial="enter" animate="center" exit="exit" transition={reduce ? REDUCED : SHEET}>
      <ScreenView frame={frame} kids={kids} />
      <div className={present ? "absolute inset-0" : "pointer-events-none absolute inset-0"}>{children}</div>
    </motion.div>
  );
}
