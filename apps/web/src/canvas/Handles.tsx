"use client";
/**
 * Eight resize handles on a box in world units, drawn at a constant screen size and straddling the border (canvas
 * audit #4). The south-east handle is the keyboard-reachable one and keeps the old test id; the others are pointer
 * only. Shift while dragging locks the aspect ratio. On a touch screen each hit area is 44px (an invisible ring).
 */
import type { PointerEvent as ReactPointerEvent } from "react";
import { HANDLE_CURSOR, HANDLES, type Handle } from "./resize";

/** Visible square and hit area, in screen px. */
const DOT = 9;
const HIT = 18;
/** The hit area on a touch screen, in screen px. Only an invisible ring grows; the drawn square keeps its size. */
export const COARSE_HIT = 44;

/**
 * Grows a handle's hit area to COARSE_HIT screen px on a coarse pointer with a `::before` ring, so the visible handle
 * does not change. `size` is the handle's own box in screen px, `px` one screen px in the handle's units (1 / zoom).
 */
export function coarseHit(size: number, px: number): { className: string; style: Record<string, string> } {
  return {
    className: "pointer-coarse:before:absolute pointer-coarse:before:inset-[calc(var(--coarse-pad)*-1)] pointer-coarse:before:content-['']",
    style: { "--coarse-pad": `${(Math.max(0, COARSE_HIT - size) / 2) * px}px` },
  };
}

export function Handles({ zoom, testId, label, onDown }: {
  zoom: number;
  /** Test id per handle; the south-east one gets the plain id. */
  testId: (h: Handle) => string;
  label: string;
  onDown: (e: ReactPointerEvent, h: Handle) => void;
}) {
  const hit = HIT / zoom;
  const dot = DOT / zoom;
  const coarse = coarseHit(HIT, 1 / zoom);
  return (
    <>
      {HANDLES.map((h) => {
        const x = h.includes("w") ? "0%" : h.includes("e") ? "100%" : "50%";
        const y = h.includes("n") ? "0%" : h.includes("s") ? "100%" : "50%";
        const se = h === "se";
        return (
          <button
            key={h}
            type="button"
            data-testid={testId(h)}
            data-handle={h}
            aria-label={se ? label : `${label} from ${h}`}
            tabIndex={se ? undefined : -1}
            aria-hidden={se ? undefined : true}
            onPointerDown={(e) => onDown(e, h)}
            className={"absolute z-10 grid place-items-center " + coarse.className}
            style={{ ...coarse.style, left: x, top: y, width: hit, height: hit, marginLeft: -hit / 2, marginTop: -hit / 2, cursor: HANDLE_CURSOR[h] }}
          >
            <span
              className="block rounded-[2px] border-brand bg-white shadow-sm"
              style={{ width: dot, height: dot, borderWidth: 1.5 / zoom }}
            />
          </button>
        );
      })}
    </>
  );
}
