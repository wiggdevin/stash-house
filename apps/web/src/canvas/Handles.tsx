"use client";
import type { PointerEvent as ReactPointerEvent } from "react";
import { HANDLE_CURSOR, HANDLES, type Handle } from "./resize";

const DOT = 9;
const HIT = 18;
export const COARSE_HIT = 44;

export function coarseHit(size: number, px: number): { className: string; style: Record<string, string> } {
  return {
    className: "pointer-coarse:before:absolute pointer-coarse:before:inset-[calc(var(--coarse-pad)*-1)] pointer-coarse:before:content-['']",
    style: { "--coarse-pad": `${(Math.max(0, COARSE_HIT - size) / 2) * px}px` },
  };
}

export function Handles({ zoom, testId, label, onDown }: {
  zoom: number;
  testId: (h: Handle) => string;
  label: string;
  onDown: (e: ReactPointerEvent, h: Handle) => void;
}) {
  const hit = HIT / zoom, dot = DOT / zoom, coarse = coarseHit(HIT, 1 / zoom);
  return (
    <>
      {HANDLES.map((h) => {
        const se = h === "se";
        return (
          <button
            key={h} type="button" data-testid={testId(h)} data-handle={h}
            aria-label={se ? label : `${label} from ${h}`} tabIndex={se ? undefined : -1} aria-hidden={se ? undefined : true}
            onPointerDown={(e) => onDown(e, h)}
            className={"absolute z-10 grid place-items-center " + coarse.className}
            style={{
              ...coarse.style, left: h.includes("w") ? "0%" : h.includes("e") ? "100%" : "50%",
              top: h.includes("n") ? "0%" : h.includes("s") ? "100%" : "50%",
              width: hit, height: hit, marginLeft: -hit / 2, marginTop: -hit / 2, cursor: HANDLE_CURSOR[h],
            }}
          >
            <span className="block rounded-[2px] border-brand bg-white shadow-sm" style={{ width: dot, height: dot, borderWidth: 1.5 / zoom }} />
          </button>
        );
      })}
    </>
  );
}
