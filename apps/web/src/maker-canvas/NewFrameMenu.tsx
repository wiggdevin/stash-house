"use client";
import { FRAME_PRESETS, MAKE_TYPES, type MakeType } from "@stash/schema";
import { Frame, Plus, type LucideIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { RAIL_BUTTON, railMenuPlace } from "@/canvas/sidebar/CanvasRail";
import { bottomFadeMask, useMoreBelow } from "@/canvas/useEdgeFade";
import { MAKE_LABEL } from "./insert";

type AddChoice = { name: string; label: string; Icon: LucideIcon; disabled: boolean; onClick: () => void };
const ROW_CLS = "flex h-[34px] w-full items-center rounded-[10px] px-2.5 text-left text-[15px] text-foreground outline-none hover:bg-gray-900 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-gray-400 max-sm:h-11 pointer-coarse:h-11";

export function NewFrameMenu({ onCreate, side, choices }: {
  onCreate: (makeType: MakeType, presetId: string) => void; side?: number; choices?: AddChoice[];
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
    const close = (e: PointerEvent) => { if (!menu.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false); };
    const resize = () => { if (menu.current?.contains(document.activeElement)) btn.current?.focus(); setOpen(false); };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("resize", resize);
    return () => { window.removeEventListener("pointerdown", close, true); window.removeEventListener("resize", resize); };
  }, [open]);
  const pick = (fn: () => void) => { setOpen(false); btn.current?.focus(); fn(); };
  return (
    <div className="relative shrink-0">
      <button
        ref={btn} type="button" data-testid="canvas-tool-new-frame" aria-label={label} title={label}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
        onClick={() => { if (side !== undefined) setPlace(railMenuPlace(btn.current, side, Math.min(560, window.innerHeight * 0.7))); setOpen((o) => !o); }}
        className={RAIL_BUTTON}
      >
        {choices ? <Plus aria-hidden /> : <Frame aria-hidden />}
      </button>
      {open && typeof document !== "undefined" && createPortal(
        <div
          ref={(el) => { menu.current = el; fade.ref(el); }}
          id={menuId} role="menu" aria-label={label} data-testid="maker-new-frame-menu" data-hotkey-boundary
          onKeyDown={(e) => {
            const list = [...(menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]:not(:disabled)") ?? [])];
            const i = list.indexOf(document.activeElement as HTMLElement);
            if (e.key === "Escape" || e.key === "Tab") {
              if (e.key === "Escape") e.preventDefault();
              setOpen(false); btn.current?.focus();
            } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              list[(i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
            }
          }}
          data-more={fade.more || undefined}
          style={{
            ...(side !== undefined && place
              ? { left: place.left, top: place.top, bottom: "auto", translate: "none", width: `min(300px, calc(100vw - ${place.left + 12}px))`, maxHeight: `min(70dvh, 560px, ${place.maxHeight}px)` }
              : {}),
            ...bottomFadeMask(fade.more),
          }}
          className="fixed bottom-20 left-1/2 z-[65] ring-1 ring-white/[.06] max-h-[min(70dvh,560px)] w-[min(300px,calc(100vw-32px))] -translate-x-1/2 overflow-y-auto rounded-2xl bg-gray-950 p-1.5 shadow-2xl motion-safe:animate-[chip-in_180ms_cubic-bezier(.25,.25,0,1)]"
        >
          {choices?.map(({ name, label: l, Icon, disabled, onClick }) => (
            <button
              key={name} type="button" role="menuitem" tabIndex={-1} data-testid={`canvas-tool-add-${name}`} disabled={disabled}
              onClick={() => pick(onClick)} className={`${ROW_CLS} gap-2.5 disabled:opacity-35`}
            >
              <Icon className="size-4 shrink-0" strokeWidth={2.15} aria-hidden />
              <span className="truncate" title={l}>{l}</span>
            </button>
          ))}
          {MAKE_TYPES.map((t) => (
            <div key={t} role="group" aria-label={MAKE_LABEL[t]} className="pb-1">
              <p className="px-2.5 pt-1.5 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase" aria-hidden>{MAKE_LABEL[t]}</p>
              {FRAME_PRESETS.filter((x) => x.makeType === t).map((x) => {
                const name = x.label.replace(/\s*\d+\s*×\s*\d+$/, "") || x.label;
                return (
                  <button
                    key={x.id} type="button" role="menuitem" tabIndex={-1} data-testid={`maker-new-frame-${x.id}`}
                    aria-label={`${MAKE_LABEL[t]} · ${name} ${x.width} × ${x.height}`}
                    onClick={() => pick(() => onCreate(t, x.id))}
                    className={`${ROW_CLS} justify-between gap-3 leading-[22px] transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] focus-visible:bg-gray-900`}
                  >
                    <span className="truncate">{name}</span>
                    <span className="shrink-0 text-[13px] text-muted-foreground tabular-nums">{x.width} × {x.height}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}
