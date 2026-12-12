"use client";
/**
 * "More" at the end of the canvas rail (2026-12-11, round 2): the less-used tools and the arrange tools in one menu, so
 * the rail fits a 900px window (and 390x844) without scrolling. Each row keeps its tool's test id, accessible name,
 * disabled state and on/off state, and shows its keyboard shortcut; the shortcuts work with the menu closed. It opens
 * right of the rail like New frame and Make from this, and closes on Escape, an outside click, a resize or a pick,
 * with focus back on the More button. Menu look: the New frame menu's.
 */
import { Ellipsis } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { railMenuPlace } from "../layout";
import { bottomFadeMask, useMoreBelow } from "../useEdgeFade";
import { RAIL_BUTTON } from "./CanvasRail";

export type MoreItem = {
  /** The tool's name: the row's test id is `canvas-tool-<name>`, as on the rail. */
  name: string;
  /** The accessible name and tooltip, the rail tool's label (a trailing "(shortcut)" is not shown in the row). */
  label: string;
  /** The shortcut as shown (`⌘]`) and as `aria-keyshortcuts` (`Meta+BracketRight`). */
  keys?: { show: string; aria: string };
  icon: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  /** On/off tools (library, snap, lock, sheet): a checkbox row. */
  checked?: boolean;
};

const ROW = "[role=menuitem],[role=menuitemcheckbox]";
/** The menu's expected height for placement: 34px rows (44px on touch, `pointer-coarse:h-11`) and 6px padding. */
const menuHeight = (n: number) => n * (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches ? 44 : 34) + 12;

export function RailMoreMenu({ items, side }: { items: MoreItem[]; side: number }) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ left: number; top: number; maxH: number } | null>(null);
  const menuId = useId();
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const fade = useMoreBelow<HTMLDivElement>();
  const rows = () => [...(menu.current?.querySelectorAll<HTMLElement>(ROW) ?? [])].filter((r) => !(r as HTMLButtonElement).disabled);
  const close = () => {
    setOpen(false);
    btn.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    // The first row that can act takes focus; with none, the menu itself, so Escape still closes it.
    (rows()[0] ?? menu.current)?.focus();
    // An outside press closes it with focus back on More; a press on something that takes focus then takes it.
    const outside = (e: PointerEvent) => {
      if (menu.current?.contains(e.target as Node) || btn.current?.contains(e.target as Node)) return;
      if (menu.current?.contains(document.activeElement)) btn.current?.focus();
      setOpen(false);
    };
    // Its place was measured beside the button at open: a resize closes it, focus back on the button.
    const resize = () => {
      if (menu.current?.contains(document.activeElement)) btn.current?.focus();
      setOpen(false);
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("resize", resize);
    };
  }, [open]);
  return (
    <div className="relative shrink-0">
      <button
        ref={btn}
        type="button"
        data-testid="canvas-tool-more"
        aria-label="More tools"
        title="More tools"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => {
          // It ends where the rail ends: the window's foot on wide screens, 8px above the chat box on phones.
          const floor = btn.current?.closest("[data-testid=canvas-rail]")?.getBoundingClientRect().bottom || window.innerHeight;
          const at = railMenuPlace(btn.current?.getBoundingClientRect(), side, floor, menuHeight(items.length));
          setPlace({ ...at, maxH: Math.max(120, floor - at.top - 8) });
          setOpen((o) => !o);
        }}
        className={`${RAIL_BUTTON} aria-expanded:bg-gray-800`}
      >
        <Ellipsis className="size-4" aria-hidden />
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
              aria-label="More tools"
              tabIndex={-1}
              data-testid="canvas-more-menu"
              data-hotkey-boundary
              onKeyDown={(e) => {
                const list = rows();
                const i = list.indexOf(document.activeElement as HTMLElement);
                if (e.key === "Escape") {
                  e.preventDefault();
                  close();
                } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  if (list.length) list[(i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
                } else if (e.key === "Home" || e.key === "End") {
                  e.preventDefault();
                  list[e.key === "Home" ? 0 : list.length - 1]?.focus();
                } else if (e.key === "Tab") {
                  // A menu is one stop: Tab leaves it, from the More button.
                  e.preventDefault();
                  close();
                }
              }}
              // A bottom fade while rows sit below its edge (a short window).
              data-more={fade.more || undefined}
              style={{ ...(place ? { left: place.left, top: place.top, maxHeight: place.maxH } : {}), ...bottomFadeMask(fade.more) }}
              className="fixed z-50 w-[min(280px,calc(100vw-72px))] overflow-y-auto rounded-2xl bg-gray-950 p-1.5 shadow-2xl outline-none motion-safe:animate-[chip-in_180ms_cubic-bezier(.25,.25,0,1)]"
            >
              {items.map((it) => (
                <button
                  key={it.name}
                  type="button"
                  role={it.checked === undefined ? "menuitem" : "menuitemcheckbox"}
                  aria-checked={it.checked}
                  tabIndex={-1}
                  data-testid={`canvas-tool-${it.name}`}
                  aria-label={it.label}
                  title={it.label}
                  aria-keyshortcuts={it.keys?.aria}
                  disabled={it.disabled}
                  onClick={() => {
                    // The row unmounts with the menu: focus goes back to More first, then the tool acts.
                    close();
                    it.onClick();
                  }}
                  // 44px rows on touch; 34px with a mouse (the New frame menu's rows).
                  className="flex h-[34px] w-full items-center gap-2.5 rounded-[10px] px-2.5 text-left text-[15px] leading-[22px] text-foreground outline-none transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] hover:bg-gray-900 focus-visible:bg-gray-900 disabled:opacity-35 disabled:hover:bg-transparent aria-checked:text-white pointer-coarse:h-11"
                >
                  <span className="grid size-4 shrink-0 place-items-center text-muted-foreground" aria-hidden>
                    {it.icon}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{it.keys ? it.label.replace(/\s*\([^)]*\)$/, "") : it.label}</span>
                  {it.checked ? <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-foreground" /> : null}
                  {it.keys ? (
                    <kbd aria-hidden className="shrink-0 font-sans text-[13px] text-muted-foreground tabular-nums">
                      {it.keys.show}
                    </kbd>
                  ) : null}
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
