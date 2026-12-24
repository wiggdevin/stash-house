"use client";
import { TRAY_WIDTH } from "@stash/schema";
import { useRef, type PointerEvent as ReactPointerEvent } from "react";
import { clampTrayWidth, keyWidth } from "./width";

export function ResizeHandle({ width, max = TRAY_WIDTH.max, onWidth, onCommit }: { width: number; max?: number; onWidth: (w: number) => void; onCommit: (w: number) => void }) {
  const drag = useRef<{ x: number; w: number; id: number } | null>(null);
  const last = useRef(width);
  last.current = width;
  const up = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current || e.pointerId !== drag.current.id) return;
    drag.current = null;
    onCommit(last.current);
  };
  return (
    <div
      role="separator" aria-orientation="vertical" aria-label="Resize library"
      aria-valuemin={TRAY_WIDTH.min} aria-valuemax={max} aria-valuenow={width}
      tabIndex={0} data-testid="canvas-tray-resize"
      onPointerDown={(e) => { if (e.button !== 0) return; e.preventDefault(); e.currentTarget.setPointerCapture?.(e.pointerId); drag.current = { x: e.clientX, w: width, id: e.pointerId }; }}
      onPointerMove={(e) => { const d = drag.current; if (d && e.pointerId === d.id) onWidth(clampTrayWidth(d.w + e.clientX - d.x)); }}
      onPointerUp={up} onPointerCancel={up}
      onKeyDown={(e) => { const w = keyWidth(width, e.key, e.shiftKey); if (w === null) return; e.preventDefault(); e.stopPropagation(); onWidth(w); onCommit(w); }}
      className="group absolute top-0 -right-1.5 bottom-0 z-10 hidden w-3 cursor-col-resize touch-none outline-none min-[641px]:block"
    >
      <span className="absolute top-1/2 left-1/2 h-10 w-1 -translate-x-1/2 -translate-y-1/2 rounded-control bg-white/30 transition-colors duration-150 group-hover:bg-white/50 group-focus-visible:bg-white" />
    </div>
  );
}
