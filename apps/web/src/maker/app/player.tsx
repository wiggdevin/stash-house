"use client";
/**
 * The flow player (A1; make-types spec section 3, step 4). A dialog over the whole page: the start screen at device
 * size (scaled down to fit), its hotspots as invisible buttons. A click on a hotspot pushes its target in from the
 * right on the SHEET spring (Back slides it out again); a click that misses every hotspot flashes them, so a dead
 * end is visible. Reduced motion: the screens crossfade (REDUCED) instead. Back, Restart and the flash are player
 * state only; nothing here writes to the doc. It reads the live frames, so an edit by a peer shows at once.
 */
import { NO_FILL_CANVAS } from "../node-css";
import type { FrameNode, NativeNode } from "@stash/schema";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { REDUCED, SHEET } from "@/agent-ui/dock/motion";
import { useFocusTrap } from "@/library/focus-trap";
import { frameDecor } from "@/maker-canvas/frame-decor";
import { hotspotsOf, screensOf } from "./flow";
import { appPlayer, type PlayView } from "./player-store";
import { ScreenView } from "./screen";

/** How long the miss flash stays (ms). */
export const FLASH_MS = 650;
const BAR_H = 56;
const PAD = 24;

function useViewport() {
  const [vp, setVp] = useState(() => (typeof window === "undefined" ? { w: 1440, h: 900 } : { w: window.innerWidth, h: window.innerHeight }));
  useEffect(() => {
    const on = () => setVp({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return vp;
}

/** The scale that fits a device (screen plus bezel) under the bar; never above 1. */
export function fitScale(w: number, h: number, bezel: number, vp: { w: number; h: number }): number {
  const pad = vp.w <= 640 ? 12 : PAD;
  return Math.min(1, (vp.w - pad * 2) / (w + bezel * 2), (vp.h - BAR_H - pad * 2) / (h + bezel * 2));
}

type Step = { frameId: string; dir: 1 | -1 };

/** The history the player shows: deleted screens left out, then a screen repeated back to back kept once. */
function liveHistory(h: readonly string[], screens: readonly FrameNode[]): string[] {
  return h.filter((id) => screens.some((f) => f.id === id)).filter((id, i, kept) => id !== kept[i - 1]);
}

export function FlowPlayer({ view, frames, childrenOf }: { view: PlayView; frames: readonly FrameNode[]; childrenOf: ReadonlyMap<string, readonly NativeNode[]> }) {
  const screens = useMemo(() => screensOf(frames, view.makeId), [frames, view.makeId]);
  const byId = useMemo(() => new Map(frames.map((f) => [f.id, f])), [frames]);
  const start = screens.find((f) => f.id === view.startFrameId) ?? screens[0];
  const [history, setHistory] = useState<string[]>(() => (start ? [start.id] : []));
  const [dir, setDir] = useState<1 | -1>(1);
  const [flash, setFlash] = useState(0);
  const reduce = useReducedMotion() ?? false;
  const ref = useRef<HTMLDivElement>(null);
  const vp = useViewport();
  useFocusTrap(ref);

  // A screen deleted while playing drops out of the history; with no screens left the player closes.
  const live = liveHistory(history, screens);
  const currentId = live.at(-1) ?? start?.id;
  const current = currentId ? byId.get(currentId) : undefined;
  useEffect(() => {
    if (!start) appPlayer.close();
  }, [start]);

  // Steps act on the history the player shows: deleted screens left out, the fallback start when none is left
  // (audit 2026-12-15). Back pops one screen of that history.
  const go = useCallback(
    (step: Step) => {
      setDir(step.dir);
      setHistory((h) => {
        const kept = liveHistory(h, screens);
        const now = kept.length || !start ? kept : [start.id];
        if (step.dir === 1) return [...now, step.frameId];
        return now.length > 1 ? now.slice(0, -1) : now;
      });
    },
    [screens, start],
  );
  const back = useCallback(() => {
    if (live.length > 1) go({ frameId: live.at(-2)!, dir: -1 });
  }, [live, go]);
  const restart = useCallback(() => {
    if (!start || (live.length === 1 && live[0] === start.id)) return;
    setDir(-1);
    setHistory([start.id]);
  }, [start, live]);

  useLayoutEffect(() => {
    ref.current?.focus({ preventScroll: true });
  }, []);
  // A screen change can disable the focused Back button or unmount the clicked hotspot; focus then falls to
  // <body> and Esc stops reaching the dialog. Pull it back so the keys keep working.
  useEffect(() => {
    const el = ref.current;
    const active = document.activeElement as HTMLButtonElement | null;
    if (el && (!el.contains(active) || active?.disabled)) el.focus({ preventScroll: true });
  }, [currentId, live.length]);
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(0), FLASH_MS);
    return () => clearTimeout(t);
  }, [flash]);

  if (!current || !start) return null;
  const decor = frameDecor(current) ?? { radius: 0, bezel: 0, safeTop: 0, safeBottom: 0 };
  const scale = fitScale(current.width, current.height, decor.bezel, vp);
  const kids = childrenOf.get(current.id) ?? [];
  const spots = hotspotsOf(byId, current, kids);
  const page = screens.findIndex((f) => f.id === current.id);

  const onMiss = (e: ReactMouseEvent) => {
    if ((e.target as HTMLElement).closest("[data-hotspot]")) return;
    setFlash((n) => n + 1);
  };

  return createPortal(
    <motion.div
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label={`Play flow: ${start.name}`}
      tabIndex={-1}
      data-testid="app-player"
      data-hotkey-boundary
      className="fixed inset-0 z-[70] flex flex-col items-center bg-black/85 outline-none backdrop-blur-sm"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={reduce ? REDUCED : { duration: 0.16, ease: "linear" }}
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") {
          e.preventDefault();
          appPlayer.close();
        } else if (e.key === "ArrowLeft" || e.key === "Backspace") {
          e.preventDefault();
          back();
        }
      }}
    >
      <div className="flex w-full max-w-[720px] shrink-0 items-center gap-2 px-3" style={{ height: BAR_H }}>
        <BarButton testId="app-player-back" label="Back" disabled={live.length < 2} onClick={back}>
          <svg viewBox="0 0 16 16" className="size-4" aria-hidden>
            <path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className="max-sm:sr-only">Back</span>
        </BarButton>
        <p className="min-w-0 flex-1 truncate text-center text-xs text-gray-300" aria-live="polite">
          <span className="font-medium text-white">{current.name}</span>
          <span className="ml-1.5 tabular-nums text-gray-500">
            {page + 1} of {screens.length}
          </span>
        </p>
        <BarButton testId="app-player-restart" label="Restart from the first screen" disabled={current.id === start.id && live.length < 2} onClick={restart}>
          <svg viewBox="0 0 16 16" className="size-4" aria-hidden>
            <path d="M3.5 8a4.5 4.5 0 1 0 1.3-3.2M3.5 3v2.5H6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className="max-sm:sr-only">Restart</span>
        </BarButton>
        <BarButton testId="app-player-close" label="Close player" onClick={() => appPlayer.close()}>
          <svg viewBox="0 0 16 16" className="size-4" aria-hidden>
            <path d="m4 4 8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </BarButton>
      </div>
      <div className="grid min-h-0 w-full flex-1 place-items-center">
        <div
          data-testid="app-player-device"
          className="relative"
          style={{ width: (current.width + decor.bezel * 2) * scale, height: (current.height + decor.bezel * 2) * scale }}
        >
          <div
            className="absolute top-0 left-0 origin-top-left"
            style={{ width: current.width + decor.bezel * 2, height: current.height + decor.bezel * 2, transform: `scale(${scale})`, padding: decor.bezel, borderRadius: decor.radius + decor.bezel, background: "#0b0b0c", boxShadow: "0 0 0 1px rgb(var(--gray-800) / 0.8), 0 24px 80px rgb(0 0 0 / 0.5)" }}
          >
            <div className="relative size-full overflow-hidden" style={{ borderRadius: decor.radius, background: current.background ?? NO_FILL_CANVAS }} onClick={onMiss}>
              <AnimatePresence initial={false} custom={dir}>
                <PlayerScreen key={current.id} frame={current} kids={kids} width={current.width} reduce={reduce} dir={dir}>
                  {spots.map((s) => {
                    const to = byId.get((kids.find((k) => k.id === s.nodeId)?.linkTo ?? "") as string);
                    return (
                      <button
                        key={s.nodeId}
                        type="button"
                        data-hotspot={s.nodeId}
                        data-testid={`app-player-hotspot-${s.nodeId}`}
                        aria-label={`Go to ${to?.name ?? "the next screen"}`}
                        className="absolute cursor-pointer rounded-[inherit] outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--brand))]"
                        style={{ ...box(s.box) }}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (to) go({ frameId: to.id, dir: 1 });
                        }}
                      />
                    );
                  })}
                </PlayerScreen>
              </AnimatePresence>
              {flash ? (
                <div key={flash} data-testid="app-player-flash" aria-hidden className="pointer-events-none absolute inset-0">
                  {spots.map((s) => (
                    <motion.div
                      key={s.nodeId}
                      className="absolute rounded-md"
                      style={{ ...box(s.box), background: "rgb(var(--brand) / 0.28)", boxShadow: "0 0 0 2px rgb(var(--brand))" }}
                      initial={{ opacity: 0 }}
                      animate={{ opacity: [0, 1, 1, 0] }}
                      transition={{ duration: FLASH_MS / 1000, times: [0, 0.15, 0.6, 1], ease: "linear" }}
                    />
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>
      {spots.length === 0 ? (
        <p className="pb-4 text-[11px] text-gray-500" data-testid="app-player-dead-end">
          No links on this screen yet. Drag from a layer to a screen to add one.
        </p>
      ) : (
        <p className="pb-4 text-[11px] text-gray-500 max-sm:sr-only">Click a linked layer to follow it. Esc closes.</p>
      )}
    </motion.div>,
    document.body,
  );
}

const box = (b: { left: number; top: number; width: number; height: number }) => ({ left: b.left, top: b.top, width: b.width, height: b.height });

function BarButton({ testId, label, disabled, onClick, children }: { testId: string; label: string; disabled?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="inline-flex min-h-9 min-w-9 items-center justify-center gap-1.5 rounded-full px-3 text-xs font-medium text-gray-200 hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40 max-sm:min-h-11 max-sm:min-w-11"
    >
      {children}
    </button>
  );
}

/** One screen in the stack: the push slide (or a crossfade under reduced motion). The leaving copy drops its test id. */
function PlayerScreen({ frame, kids, width, reduce, dir, children }: { frame: FrameNode; kids: readonly NativeNode[]; width: number; reduce: boolean; dir: 1 | -1; children: React.ReactNode }) {
  const present = useIsPresent();
  const variants = reduce
    ? { enter: { opacity: 0, x: 0 }, center: { opacity: 1, x: 0 }, exit: { opacity: 0, x: 0 } }
    : {
        enter: (d: 1 | -1) => ({ x: d === 1 ? width : -width * 0.3, opacity: 1 }),
        center: { x: 0, opacity: 1 },
        exit: (d: 1 | -1) => ({ x: d === 1 ? -width * 0.3 : width, opacity: 1 }),
      };
  return (
    <motion.div
      data-testid={present ? "app-player-screen" : "app-player-screen-leaving"}
      data-frame-id={frame.id}
      className="absolute inset-0"
      style={{ zIndex: present ? (dir === 1 ? 2 : 1) : dir === 1 ? 1 : 2, boxShadow: reduce ? undefined : "-12px 0 32px rgb(0 0 0 / 0.18)" }}
      custom={dir}
      variants={variants}
      initial="enter"
      animate="center"
      exit="exit"
      transition={reduce ? REDUCED : SHEET}
    >
      <ScreenView frame={frame} kids={kids} />
      <div className={present ? "absolute inset-0" : "pointer-events-none absolute inset-0"}>{children}</div>
    </motion.div>
  );
}
