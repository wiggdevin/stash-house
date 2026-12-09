"use client";
/**
 * "New frame" in the canvas toolbar: a menu of make types and their presets (site lists the three device sizes,
 * 1440, 820 and 390). It renders in a portal: the toolbar scrolls sideways and would clip it. The frame lands at the free spot nearest the view centre. Menu look: the Savee create
 * panel (#151515, p6, r16, rows 34px p6x10 r10, 16/22px; 180ms out, rows 100ms). Arrow keys move, Escape closes.
 */
import { FRAME_PRESETS, MAKE_TYPES, type MakeType } from "@stash/schema";
import { Frame } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { bottomFadeMask, useMoreBelow } from "@/canvas/useEdgeFade";
import { MAKE_LABEL } from "./insert";

/**
 * `bottom`: viewport px from the bottom edge to just above the bottom chrome (toolbar, agent pill, dock parts), measured
 * by the canvas host; the menu opens above it so no row sits under the pill (3x seam). Without it, 80px.
 */
export function NewFrameMenu({ onCreate, bottom }: { onCreate: (makeType: MakeType, presetId: string) => void; bottom?: number }) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const fade = useMoreBelow<HTMLDivElement>();
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const close = (e: PointerEvent) => {
      if (!menu.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", close, true);
    return () => window.removeEventListener("pointerdown", close, true);
  }, [open]);
  const items = () => [...(menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
  return (
    <div className="relative shrink-0">
      <button
        ref={btn}
        type="button"
        data-testid="canvas-tool-new-frame"
        aria-label="New frame"
        title="New frame"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((o) => !o)}
        className="grid size-11 place-items-center rounded-full text-foreground hover:bg-gray-800 aria-expanded:bg-gray-800 sm:size-9"
      >
        <Frame className="size-4" aria-hidden />
      </button>
      {open && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={(el) => {
                menu.current = el;
                fade.ref(el);
              }}
              id={menuId}
              role="menu"
              aria-label="New frame"
              data-testid="maker-new-frame-menu"
              data-hotkey-boundary
              onKeyDown={(e) => {
                const list = items();
                const i = list.indexOf(document.activeElement as HTMLElement);
                if (e.key === "Escape") {
                  e.preventDefault();
                  setOpen(false);
                  btn.current?.focus();
                } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  list[(i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
                }
              }}
              // Clear of the status pill at the top (56px) when it opens above the measured chrome.
              // A bottom fade while more make types sit below the scroll edge (3z WARN 11).
              data-more={fade.more || undefined}
              style={{ ...(bottom === undefined ? {} : { bottom, maxHeight: `min(70dvh, 560px, calc(100dvh - ${bottom + 56}px))` }), ...bottomFadeMask(fade.more) }}
              className="fixed bottom-20 left-1/2 z-50 max-h-[min(70dvh,560px)] w-[min(300px,calc(100vw-32px))] -translate-x-1/2 overflow-y-auto rounded-2xl bg-gray-950 p-1.5 shadow-2xl motion-safe:animate-[chip-in_180ms_cubic-bezier(.25,.25,0,1)]"
            >
              {MAKE_TYPES.map((t) => (
                <div key={t} role="group" aria-label={MAKE_LABEL[t]} className="pb-1">
                  <p className="px-2.5 pt-1.5 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase" aria-hidden>
                    {MAKE_LABEL[t]}
                  </p>
                  {FRAME_PRESETS.filter((x) => x.makeType === t).map((x) => (
                    <button
                      key={x.id}
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      data-testid={`maker-new-frame-${x.id}`}
                      onClick={() => {
                        setOpen(false);
                        // The focused item unmounts with the menu: put focus back on the trigger (audit 2026-12-09 #112).
                        btn.current?.focus();
                        onCreate(t, x.id);
                      }}
                      // 44px rows on touch (3z WARN 11); 34px with a mouse.
                      className="flex h-[34px] w-full items-center pointer-coarse:h-11 justify-between gap-3 rounded-[10px] px-2.5 text-left text-[15px] leading-[22px] text-foreground transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] outline-none hover:bg-gray-900 focus-visible:bg-gray-900"
                    >
                      <span className="truncate">{x.label.replace(/\s*\d+\s*×\s*\d+$/, "") || x.label}</span>
                      <span className="shrink-0 text-[13px] text-muted-foreground tabular-nums">
                        {x.width} × {x.height}
                      </span>
                    </button>
                  ))}
                </div>
              ))}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
