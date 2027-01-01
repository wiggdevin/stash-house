"use client";
import { FRAME_PRESETS, MAKE_TYPES, type MakeType } from "@stash/schema";
import { Clapperboard, Frame, Globe, LayoutGrid, Megaphone, Palette, Plus, Scissors, Smartphone, SquarePlay, type LucideIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FLOAT_MENU } from "@/canvas/chrome";
import { railMenuPlace } from "@/canvas/sidebar/CanvasRail";
import { bottomFadeMask, useMoreBelow } from "@/canvas/useEdgeFade";
import { cn } from "@/lib/cn";
import { IconButton, Row } from "@/ui";
import { MAKE_LABEL } from "./insert";

type AddChoice = { name: string; label: string; text: string; Icon: LucideIcon; disabled: boolean; onClick: () => void };
const ROW_CLS = "min-h-10 max-sm:min-h-11 pointer-coarse:min-h-11 disabled:opacity-50 text-sm";

/** Priority order: frequently used makers first, ads and clips at the bottom. */
const MAKER_ORDER: readonly MakeType[] = ["site", "motion", "storyboard", "brand-kit", "app-screen", "board", "clip", "ad"];
const SECONDARY_START = new Set<MakeType>(["clip"]);

const MAKER_META: Record<MakeType, { Icon: LucideIcon; badge: string; dot: string }> = {
  site: { Icon: Globe, badge: "bg-maker-site/16 text-maker-site", dot: "bg-maker-site" },
  motion: { Icon: SquarePlay, badge: "bg-maker-motion/16 text-maker-motion", dot: "bg-maker-motion" },
  storyboard: { Icon: Clapperboard, badge: "bg-maker-storyboard/16 text-maker-storyboard", dot: "bg-maker-storyboard" },
  "brand-kit": { Icon: Palette, badge: "bg-maker-brand/16 text-maker-brand", dot: "bg-maker-brand" },
  "app-screen": { Icon: Smartphone, badge: "bg-maker-app/16 text-maker-app", dot: "bg-maker-app" },
  board: { Icon: LayoutGrid, badge: "bg-maker-board/16 text-maker-board", dot: "bg-maker-board" },
  clip: { Icon: Scissors, badge: "bg-maker-clip/16 text-maker-clip", dot: "bg-maker-clip" },
  ad: { Icon: Megaphone, badge: "bg-maker-ad/16 text-maker-ad", dot: "bg-maker-ad" },
};

const ORDERED_TYPES: readonly MakeType[] = [
  ...MAKER_ORDER.filter((t) => MAKE_TYPES.includes(t)),
  ...MAKE_TYPES.filter((t) => !MAKER_ORDER.includes(t)),
];

export function NewFrameMenu({ onCreate, side, choices }: { onCreate: (makeType: MakeType, presetId: string) => void; side?: number; choices?: AddChoice[] }) {
  const label = choices ? "Add" : "New frame", [open, setOpen] = useState(false), [place, setPlace] = useState<ReturnType<typeof railMenuPlace> | null>(null);
  const menuId = useId(), btn = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null), fade = useMoreBelow<HTMLDivElement>();
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>("[role=menuitem]:not(:disabled)")?.focus();
    const close = (e: PointerEvent) => { if (!menu.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false); };
    const resize = () => { if (menu.current?.contains(document.activeElement)) btn.current?.focus(); setOpen(false); };
    window.addEventListener("pointerdown", close, true); window.addEventListener("resize", resize);
    return () => { window.removeEventListener("pointerdown", close, true); window.removeEventListener("resize", resize); };
  }, [open]);
  const pick = (fn: () => void) => { setOpen(false); btn.current?.focus(); fn(); };
  return (
    <div className="relative shrink-0">
      <IconButton ref={btn} size="md" data-testid="canvas-tool-new-frame" label={label} icon={choices ? Plus : Frame} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined} className="aria-expanded:bg-gray-800 aria-expanded:text-white"
        onClick={() => { if (side !== undefined) setPlace(railMenuPlace(btn.current, side, Math.min(560, window.innerHeight * 0.7), 312)); setOpen((o) => !o); }} />
      {open && typeof document !== "undefined" && createPortal(
        <div
          ref={(el) => { menu.current = el; fade.ref(el); }} id={menuId} role="menu" aria-label={label} data-testid="maker-new-frame-menu" data-hotkey-boundary data-more={fade.more || undefined}
          onKeyDown={(e) => {
            const list = [...(menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]:not(:disabled)") ?? [])], i = list.indexOf(document.activeElement as HTMLElement);
            if (e.key === "Escape" || e.key === "Tab") { if (e.key === "Escape") e.preventDefault(); setOpen(false); btn.current?.focus(); }
            else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); list[(i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus(); }
          }}
          style={{ ...(side !== undefined && place ? { left: place.left, top: place.top, bottom: "auto", translate: "none", width: `min(312px, calc(100vw - ${place.left + 12}px))`, maxHeight: `min(70dvh, 560px, ${place.maxHeight}px)` } : {}), ...bottomFadeMask(fade.more) }}
          className={cn(FLOAT_MENU, "fixed bottom-20 left-1/2 z-[65] max-h-[min(70dvh,560px)] w-[min(312px,calc(100vw-32px))] -translate-x-1/2 overflow-y-auto")}
        >
          {choices && choices.length > 0 && (
            <div className="mb-1.5 grid grid-cols-2 gap-1 border-b border-white/10 pb-2">
              {choices.map(({ name, label: l, text, Icon, disabled, onClick }) => (
                <Row key={name} role="menuitem" tabIndex={-1} data-testid={`canvas-tool-add-${name}`} aria-label={l} disabled={disabled} onClick={() => pick(onClick)} className={cn(ROW_CLS, "px-2.5")}>
                  <Icon className="size-4 shrink-0" aria-hidden /><span className="truncate">{text}</span>
                </Row>
              ))}
            </div>
          )}
          {ORDERED_TYPES.map((t, idx) => {
            const { Icon, badge, dot } = MAKER_META[t];
            const secondary = SECONDARY_START.has(t);
            return (
              <div key={t} role="group" aria-label={MAKE_LABEL[t]} className={cn(idx > 0 && "mt-2 border-t border-white/10 pt-2", secondary && "mt-3 border-t border-white/15 pt-2.5")}>
                <div className="flex items-center gap-2 px-2 pb-1" aria-hidden>
                  <span className={cn("grid size-5 shrink-0 place-items-center rounded-row", badge)}>
                    <Icon className="size-3.5" aria-hidden />
                  </span>
                  <span className="text-xs font-semibold text-white">{MAKE_LABEL[t]}</span>
                </div>
                {FRAME_PRESETS.filter((x) => x.makeType === t).map((x) => {
                  const name = x.label.replace(/\s*\d+\s*×\s*\d+$/, "") || x.label;
                  return (
                    <Row key={x.id} role="menuitem" tabIndex={-1} data-testid={`maker-new-frame-${x.id}`} aria-label={`${MAKE_LABEL[t]} · ${name} ${x.width} × ${x.height}`} onClick={() => pick(() => onCreate(t, x.id))} className={cn(ROW_CLS, "group justify-between pl-2.5")}>
                      <span className="flex min-w-0 items-center gap-2">
                        <span aria-hidden className={cn("size-1.5 shrink-0 rounded-control opacity-75 transition-opacity group-hover:opacity-100", dot)} />
                        <span className="truncate">{name}</span>
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground tabular-nums group-hover:text-foreground">{x.width} × {x.height}</span>
                    </Row>
                  );
                })}
              </div>
            );
          })}
        </div>,
        document.body,
      )}
    </div>
  );
}
