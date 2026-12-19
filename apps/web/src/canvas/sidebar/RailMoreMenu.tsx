"use client";
import { Ellipsis, Settings } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";
import { bottomFadeMask, useMoreBelow } from "../useEdgeFade";
import { RAIL_BUTTON, railMenuPlace } from "./CanvasRail";

type MoreItem = {
  name: string; label: string; keys?: { show: string; aria: string };
  icon: ReactNode; onClick: () => void; disabled?: boolean; checked?: boolean; radio?: boolean;
};

const ROW = "[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio]";
const menuHeight = (n: number) =>
  n * (window.innerWidth < 640 || (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches) ? 44 : 34) + 12;

export function RailMoreMenu({ items, side, settings = false }: { items: MoreItem[]; side: number; settings?: boolean }) {
  const [name, label, Icon] = settings ? (["settings", "Canvas settings", Settings] as const) : (["more", "More tools", Ellipsis] as const);
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<ReturnType<typeof railMenuPlace> | null>(null);
  const menuId = useId();
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const fade = useMoreBelow<HTMLDivElement>();
  const rows = () => [...(menu.current?.querySelectorAll<HTMLElement>(ROW) ?? [])].filter((r) => !(r as HTMLButtonElement).disabled);
  const close = () => { setOpen(false); btn.current?.focus(); };

  useEffect(() => {
    if (!open) return;
    (rows()[0] ?? menu.current)?.focus();
    const dismiss = () => { if (menu.current?.contains(document.activeElement)) btn.current?.focus(); setOpen(false); };
    const outside = (e: PointerEvent) => { if (!menu.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) dismiss(); };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("resize", dismiss);
    return () => { window.removeEventListener("pointerdown", outside, true); window.removeEventListener("resize", dismiss); };
  }, [open]);

  return (
    <div className="relative shrink-0">
      <button
        ref={btn} type="button" data-testid={`canvas-tool-${name}`} aria-label={label} title={label}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined} className={RAIL_BUTTON}
        onClick={() => { setPlace(railMenuPlace(btn.current, side, settings ? 156 : menuHeight(items.length), 280)); setOpen((o) => !o); }}
      >
        <Icon aria-hidden />
      </button>
      {open && typeof document !== "undefined" && createPortal(
        <div
          ref={(el) => { menu.current = el; fade.ref(el); }}
          id={menuId} role="menu" aria-label={label} tabIndex={-1} data-testid={`canvas-${name}-menu`} data-hotkey-boundary
          data-more={fade.more || undefined} style={{ ...place, ...bottomFadeMask(fade.more) }}
          onKeyDown={(e) => {
            const list = rows();
            const i = list.indexOf(document.activeElement as HTMLElement);
            if (e.key === "Escape") { e.preventDefault(); close(); }
            else if (e.key === "Tab") close();
            else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); list[(i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus(); }
            else if (e.key === "Home" || e.key === "End") { e.preventDefault(); list[e.key === "Home" ? 0 : list.length - 1]?.focus(); }
          }}
          className={cn(
            "fixed z-[65] w-[min(280px,calc(100vw-72px))] overflow-y-auto rounded-2xl bg-gray-950 p-1.5 shadow-2xl ring-1 ring-white/[.06] outline-none motion-safe:animate-[chip-in_180ms_cubic-bezier(.25,.25,0,1)]",
            settings && "grid grid-cols-2 gap-x-1 gap-y-2 rounded-[20px] p-3",
          )}
        >
          {settings && <p className="col-span-2 px-1 text-sm font-medium text-foreground">Rail position</p>}
          {items.map((it) => (
            <button
              key={it.name} type="button" tabIndex={-1} data-testid={`canvas-tool-${it.name}`}
              role={it.radio ? "menuitemradio" : it.checked === undefined ? "menuitem" : "menuitemcheckbox"}
              aria-checked={it.checked} aria-label={it.label} title={it.label} aria-keyshortcuts={it.keys?.aria} disabled={it.disabled}
              onClick={() => { close(); it.onClick(); }}
              className={cn(
                "flex h-[34px] w-full items-center gap-2.5 rounded-[10px] px-2.5 text-left text-[15px] leading-[22px] text-foreground outline-none transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] hover:bg-gray-900 focus-visible:bg-gray-900 disabled:opacity-35 disabled:hover:bg-transparent aria-checked:text-white max-sm:h-11 pointer-coarse:h-11 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-gray-400",
                it.radio && "h-11 justify-center rounded-full bg-gray-900 text-center text-sm aria-checked:bg-white aria-checked:text-black",
                settings && !it.radio && "col-span-2 h-11",
              )}
            >
              <span className="grid size-4 shrink-0 place-items-center [&_svg]:size-4 [&_svg]:stroke-[2.15]" aria-hidden>{it.icon}</span>
              <span className={cn("min-w-0 truncate", !it.radio && "flex-1")}>{it.keys ? it.label.replace(/\s*\([^)]*\)$/, "") : it.label}</span>
              {it.checked && !settings && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-foreground" />}
              {it.keys && <kbd aria-hidden className="shrink-0 font-sans text-[13px] text-muted-foreground tabular-nums">{it.keys.show}</kbd>}
              {settings && !it.radio && (
                <span aria-hidden className={cn("flex h-5 w-8 items-center rounded-full p-0.5", it.checked ? "justify-end bg-white" : "bg-gray-400")}>
                  <span className="size-4 rounded-full bg-black" />
                </span>
              )}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}
