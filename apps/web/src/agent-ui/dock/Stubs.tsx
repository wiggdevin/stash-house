"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
/**
 * Context stubs in the tray (owner: Agent-B; dock.md §8, §12 item 12): 28px chips with a 20px thumb (r6), a label and ×.
 * At most 3 show, then "+N" under a right fade. × excludes that item from this message only (the canvas selection does
 * not change); Backspace in an empty composer excludes the last one. Count changes do not animate.
 */
import { X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { coverSrc } from "../thread/ResultCard";
import { motionProps, stubMotion } from "./motion";

export interface Stub {
  id: string;
  label: string;
  cover: string | null;
}

export const STUB_CAP = 3;

export function Stubs({ stubs, onExclude, reduced }: { stubs: readonly Stub[]; onExclude: (id: string) => void; reduced: boolean }) {
  if (!stubs.length) return null;
  const shown = stubs.slice(0, STUB_CAP);
  const more = stubs.length - shown.length;
  return (
    <ul data-testid="agent-stubs" className="relative flex min-w-0 items-center gap-1.5 overflow-hidden" aria-label="Context for this message">
      <AnimatePresence initial={false}>
        {shown.map((s, i) => {
          const src = coverSrc(s.cover);
          return (
            <motion.li key={s.id} layout={reduced ? false : "position"} {...motionProps(stubMotion(reduced, i))} style={{ originX: 0 }} className="flex h-7 max-w-40 shrink-0 items-center gap-1.5 rounded-full bg-gray-800 pr-0.5 pl-1 text-xs text-gray-300 max-sm:h-11">
              {src ? <ScopedImg src={src} alt="" className="size-5 shrink-0 rounded-md object-cover" /> : <span aria-hidden className="size-5 shrink-0 rounded-md bg-gray-700" />}
              <span className="min-w-0 truncate" data-testid="agent-stub">{s.label}</span>
              <button
                type="button"
                data-testid="agent-stub-remove"
                aria-label={`Leave ${s.label} out of this message`}
                title="Leave out of this message"
                onClick={() => onExclude(s.id)}
                className="grid size-6 shrink-0 place-items-center rounded-full text-gray-400 hover:bg-gray-700 hover:text-white focus-visible:outline-2 focus-visible:outline-[rgb(255_255_255/.32)] max-sm:size-11"
              >
                <X className="size-3" aria-hidden />
              </button>
            </motion.li>
          );
        })}
      </AnimatePresence>
      {more > 0 ? (
        <li data-testid="agent-stub-more" className="relative shrink-0 pl-3 text-xs tabular-nums text-gray-400">
          <span aria-hidden className="pointer-events-none absolute inset-y-0 -left-6 w-6 bg-gradient-to-r from-transparent to-[rgb(21_21_21)]" />+{more}
        </li>
      ) : null}
    </ul>
  );
}
