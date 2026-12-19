"use client";
import type { FrameNode } from "@stash/schema";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useMemo } from "react";
import { REDUCED, RISE } from "@/agent-ui/dock/motion";
import type { MakerOverlay } from "../types";
import { cameraLabel, shotTypeLabel } from "./labels";
import { formatS, SHOT_CAPTION_BAND, shotOf } from "./model";
import { useBoardViews } from "./store";

const CARD_GAP = 10, CARD_MIN_W = 96, RING = 2;

export const Overlay: MakerOverlay | null = function StoryboardOverlay({ frames, zoom }) {
  const px = 1 / Math.max(zoom, 0.01), reduced = useReducedMotion(), views = useBoardViews();
  const card = 76 * px <= SHOT_CAPTION_BAND ? "full" : 28 * px <= SHOT_CAPTION_BAND ? "short" : null;
  const boards = useMemo(() => {
    const by = new Map<string, FrameNode[]>();
    for (const f of frames) if (f.makeType === "storyboard" && f.makeId) (by.get(f.makeId) ?? (by.set(f.makeId, []), by.get(f.makeId)!)).push(f);
    for (const list of by.values()) list.sort((a, b) => a.page - b.page || (a.id < b.id ? -1 : 1));
    return by;
  }, [frames]);
  if (!boards.size) return null;

  const ring = (key: string, testId: string, f: FrameNode, color: string) => (
    <motion.div
      key={key} data-testid={testId} className="absolute rounded-[2px]"
      style={{ left: f.left - f.width / 2 - RING * px, top: f.top - f.height / 2 - RING * px, width: f.width + RING * 2 * px, height: f.height + RING * 2 * px, boxShadow: `0 0 0 ${RING * px}px ${color}` }}
      initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={reduced ? REDUCED : RISE}
    />
  );

  return (
    <div data-testid="sb-overlay" className="pointer-events-none absolute top-0 left-0" style={{ width: 0, height: 0 }} aria-hidden>
      {[...boards].map(([makeId, list]) => {
        const { current = null, playingId = null } = views.get(makeId) ?? {};
        return list.map((f, i) => {
          const shot = shotOf(f, i), screenW = f.width * zoom, l = f.left - f.width / 2, t = f.top - f.height / 2;
          return (
            <div key={f.id}>
              <AnimatePresence>
                {current === f.id && ring("ring", "sb-ring", f, "rgb(var(--brand))")}
                {playingId === f.id && playingId !== current && ring("play-ring", "sb-play-ring", f, "rgb(252 211 77)")}
              </AnimatePresence>
              {card && screenW >= CARD_MIN_W && (
                <div data-testid={`sb-card-${i + 1}`} className="absolute top-0 left-0 origin-top-left text-[12px] leading-4 text-[#d4d4d4]" style={{ transform: `translate(${l}px, ${t + f.height + CARD_GAP * px}px) scale(${px})`, width: screenW }}>
                  <div className="flex items-baseline justify-between gap-2">
                    <span className={current === f.id ? "font-semibold text-[#fdfdfd]" : "font-semibold text-[#a3a3a3]"}>Shot {i + 1}</span>
                    <span className="tabular-nums text-[#a3a3a3]">{formatS(shot.durationS)}</span>
                  </div>
                  {card === "full" && shot.caption && <div className="mt-0.5 line-clamp-2 text-[#d4d4d4]">{shot.caption}</div>}
                  {card === "full" && <div className="mt-0.5 truncate text-[11px] text-[#737373]">{shotTypeLabel(shot.shotType)} · {cameraLabel(shot.shotCamera)}{i > 0 && shot.transition === "fade" ? " · Fade in" : ""}</div>}
                </div>
              )}
            </div>
          );
        });
      })}
    </div>
  );
};
