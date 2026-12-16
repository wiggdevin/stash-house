"use client";
/**
 * "New frame" in the canvas toolbar: a menu of make types and their presets (site lists the three device sizes,
 * 1440, 820 and 390). It renders in a portal: the toolbar scrolls sideways and would clip it. The frame lands at the free spot nearest the view centre. Menu look: the Savee create
 * panel (#151515, p6, r16, rows 34px p6x10 r10, 16/22px; 180ms out, rows 100ms). Arrow keys move, Escape closes.
 */
import { FRAME_PRESETS, MAKE_TYPES, type MakeType } from "@stash/schema";
import { Frame, Plus, type LucideIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { RAIL_BUTTON, railMenuPlace } from "@/canvas/sidebar/CanvasRail";
import { bottomFadeMask, useMoreBelow } from "@/canvas/useEdgeFade";
import { MAKE_LABEL } from "./insert";

type AddChoice = { name: string; label: string; Icon: LucideIcon; disabled: boolean; onClick: () => void };

/** Add lists the available card and layer actions alongside the frame presets, one pick away. */
export function NewFrameMenu({ onCreate, side, choices }: {
  onCreate: (makeType: MakeType, presetId: string) => void;
  side?: number;
  choices?: AddChoice[];
}) {
  const label = choices ? "Add" : "New frame";
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<ReturnType<typeof railMenuPlace> | null>(null);
  const menuId = useId();
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const fade = useMoreBelow<HTMLDivElement>();
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>("[role=menuitem]:not(:disabled)")?.focus();
    const close = (e: PointerEvent) => {
      if (!menu.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false);
    };
    // Its place was measured beside the tool at open: a resize closes it, focus back on the tool (review rail WARN 7).
    const resize = () => {
      if (menu.current?.contains(document.activeElement)) btn.current?.focus();
      setOpen(false);
    };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("resize", resize);
    };
  }, [open]);
  const items = () => [...(menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]:not(:disabled)") ?? [])];
  return (
    <div className="relative shrink-0">
      <button
        ref={btn}
        type="button"
        data-testid="canvas-tool-new-frame"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => {
          if (side !== undefined) setPlace(railMenuPlace(btn.current, side, Math.min(560, window.innerHeight * 0.7)));
          setOpen((o) => !o);
        }}
        className={RAIL_BUTTON}
      >
        {choices ? <Plus aria-hidden /> : <Frame aria-hidden />}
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
              aria-label={label}
              data-testid="maker-new-frame-menu"
              data-hotkey-boundary
              onKeyDown={(e) => {
                const list = items();
                const i = list.indexOf(document.activeElement as HTMLElement);
                if (e.key === "Escape" || e.key === "Tab") {
                  // Let the browser advance Tab from the trigger after the portal closes.
                  if (e.key === "Escape") e.preventDefault();
                  setOpen(false);
                  btn.current?.focus();
                } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  list[(i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
                }
              }}
              // Beside the rail tool, never past the bottom edge. A bottom fade while more make types sit below the
              // scroll edge (3z WARN 11).
              data-more={fade.more || undefined}
              style={{
                ...(side !== undefined && place
                  ? { left: place.left, top: place.top, bottom: "auto", translate: "none", width: `min(300px, calc(100vw - ${place.left + 12}px))`, maxHeight: `min(70dvh, 560px, ${place.maxHeight}px)` }
                  : {}),
                ...bottomFadeMask(fade.more),
              }}
              className="fixed bottom-20 left-1/2 z-[65] ring-1 ring-white/[.06] max-h-[min(70dvh,560px)] w-[min(300px,calc(100vw-32px))] -translate-x-1/2 overflow-y-auto rounded-2xl bg-gray-950 p-1.5 shadow-2xl motion-safe:animate-[chip-in_180ms_cubic-bezier(.25,.25,0,1)]"
            >
              {choices?.map(({ name, label, Icon, disabled, onClick }) => (
                <button
                  key={name}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  data-testid={`canvas-tool-add-${name}`}
                  disabled={disabled}
                  onClick={() => {
                    setOpen(false);
                    btn.current?.focus();
                    onClick();
                  }}
                  className="flex h-[34px] w-full items-center gap-2.5 rounded-[10px] px-2.5 text-left text-[15px] text-foreground outline-none hover:bg-gray-900 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-gray-400 disabled:opacity-35 max-sm:h-11 pointer-coarse:h-11"
                >
                  <Icon className="size-4 shrink-0" strokeWidth={2.15} aria-hidden />
                  <span className="truncate" title={label}>{label}</span>
                </button>
              ))}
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
                      aria-label={`${MAKE_LABEL[t]} · ${x.label.replace(/\s*\d+\s*×\s*\d+$/, "") || x.label} ${x.width} × ${x.height}`}
                      onClick={() => {
                        setOpen(false);
                        // The focused item unmounts with the menu: put focus back on the trigger (audit 2026-12-09 #112).
                        btn.current?.focus();
                        onCreate(t, x.id);
                      }}
                      // 44px rows on touch (3z WARN 11); 34px with a mouse.
                      className="flex h-[34px] w-full items-center max-sm:h-11 pointer-coarse:h-11 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-gray-400 justify-between gap-3 rounded-[10px] px-2.5 text-left text-[15px] leading-[22px] text-foreground transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] outline-none hover:bg-gray-900 focus-visible:bg-gray-900"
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
