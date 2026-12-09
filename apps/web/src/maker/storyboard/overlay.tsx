"use client";
/**
 * Storyboard on the canvas (S1, one entry in MAKER_OVERLAYS). In world space above the frames:
 * - a shot card under each shot frame: number, length, caption, type · camera (and "Fade in");
 * - a ring around the board's current shot (the panel's current shot, or the shot the player is on).
 * Chrome keeps a constant screen size at any zoom (sizes divide by zoom). Nothing here takes pointer events, so the
 * frames under it stay selectable. The ring fades with a spring; reduced motion makes it a short linear fade.
 */
import type { FrameNode } from "@stash/schema";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useMemo } from "react";
import { REDUCED, RISE } from "@/agent-ui/dock/motion";
import type { MakerOverlay } from "../types";
import { cameraLabel, shotTypeLabel } from "./labels";
import { formatS, SHOT_CAPTION_BAND, shotOf } from "./model";
import { useBoardViews } from "./store";

/** Screen px. */
const CARD_GAP = 10;
const CARD_MIN_W = 96;
const RING = 2;
/** Screen height of the full card (gap, number row, two caption lines, type row) and of the number row alone. */
const CARD_FULL_H = 76;
const CARD_SHORT_H = 28;

export const Overlay: MakerOverlay | null = function StoryboardOverlay({ frames, zoom }) {
  const px = 1 / Math.max(zoom, 0.01);
  // A card stays inside the caption band under its shot, where nothing else sits (3z BLOCK 2): the full card when it
  // fits, the number and length alone when only that fits, none at a zoom where even that would reach past the band.
  const card = CARD_FULL_H * px <= SHOT_CAPTION_BAND ? "full" : CARD_SHORT_H * px <= SHOT_CAPTION_BAND ? "short" : null;
  const reduced = useReducedMotion();
  const views = useBoardViews();
  const boards = useMemo(() => {
    const by = new Map<string, FrameNode[]>();
    for (const f of frames) {
      if (f.makeType !== "storyboard" || !f.makeId) continue;
      const list = by.get(f.makeId) ?? [];
      list.push(f);
      by.set(f.makeId, list);
    }
    for (const list of by.values()) list.sort((a, b) => a.page - b.page || (a.id < b.id ? -1 : 1));
    return by;
  }, [frames]);
  if (!boards.size) return null;

  return (
    <div data-testid="sb-overlay" className="pointer-events-none absolute top-0 left-0" style={{ width: 0, height: 0 }} aria-hidden>
      {[...boards].map(([makeId, list]) => {
        const current = views.get(makeId)?.current ?? null;
        const playingId = views.get(makeId)?.playingId ?? null;
        return list.map((f, i) => {
          const shot = shotOf(f, i);
          const screenW = f.width * zoom;
          const l = f.left - f.width / 2;
          const t = f.top - f.height / 2;
          return (
            <div key={f.id}>
              <AnimatePresence>
                {current === f.id ? (
                  <motion.div
                    key="ring"
                    data-testid="sb-ring"
                    className="absolute rounded-[2px]"
                    style={{ left: l - RING * px, top: t - RING * px, width: f.width + RING * 2 * px, height: f.height + RING * 2 * px, boxShadow: `0 0 0 ${RING * px}px rgb(var(--brand))` }}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={reduced ? REDUCED : RISE}
                  />
                ) : null}
                {/* The playing shot is ringed in amber, apart from the edited shot's brand ring (3z WARN 9). */}
                {playingId === f.id && playingId !== current ? (
                  <motion.div
                    key="play-ring"
                    data-testid="sb-play-ring"
                    className="absolute rounded-[2px]"
                    style={{ left: l - RING * px, top: t - RING * px, width: f.width + RING * 2 * px, height: f.height + RING * 2 * px, boxShadow: `0 0 0 ${RING * px}px rgb(252 211 77)` }}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={reduced ? REDUCED : RISE}
                  />
                ) : null}
              </AnimatePresence>
              {card && screenW >= CARD_MIN_W ? (
                <div
                  data-testid={`sb-card-${i + 1}`}
                  className="absolute top-0 left-0 origin-top-left"
                  style={{ transform: `translate(${l}px, ${t + f.height + CARD_GAP * px}px) scale(${px})`, width: screenW }}
                >
                  <div className="text-[12px] leading-4 text-[#d4d4d4]">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className={current === f.id ? "font-semibold text-[#fdfdfd]" : "font-semibold text-[#a3a3a3]"}>Shot {i + 1}</span>
                      <span className="tabular-nums text-[#a3a3a3]">{formatS(shot.durationS)}</span>
                    </div>
                    {card === "full" && shot.caption ? <div className="mt-0.5 line-clamp-2 text-[#d4d4d4]">{shot.caption}</div> : null}
                    {card === "full" ? (
                      <div className="mt-0.5 truncate text-[11px] text-[#737373]">
                        {shotTypeLabel(shot.shotType)} · {cameraLabel(shot.shotCamera)}
                        {i > 0 && shot.transition === "fade" ? " · Fade in" : ""}
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          );
        });
      })}
    </div>
  );
};
