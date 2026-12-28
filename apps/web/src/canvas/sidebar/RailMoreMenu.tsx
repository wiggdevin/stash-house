"use client";
import { Check, Ellipsis, Settings } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";
import { Button, IconButton, Row, Shortcut } from "@/ui";
import { FLOAT_MENU, SELECTED } from "../chrome";
import { bottomFadeMask, useMoreBelow } from "../useEdgeFade";
import { navIndex, on } from "../utils";
import { railMenuPlace } from "./CanvasRail";

export type MoreItem = { name: string; label: string; text?: string; testId?: string; keys?: { show: string; aria: string }; icon: ReactNode; onClick: () => void; disabled?: boolean; checked?: boolean; radio?: boolean };
const ROW = "[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio]";
const menuHeight = (n: number) => n * (window.innerWidth < 640 || window.matchMedia?.("(pointer: coarse)").matches ? 44 : 40) + 16;

export function RailMoreMenu({ items, side, settings = false }: { items: MoreItem[]; side: number; settings?: boolean }) {
  const [name, label, Icon] = settings ? (["settings", "Canvas settings", Settings] as const) : (["more", "More tools", Ellipsis] as const);
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<ReturnType<typeof railMenuPlace> | null>(null);
  const menuId = useId(), btn = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null), fade = useMoreBelow<HTMLDivElement>();
  const rows = () => [...(menu.current?.querySelectorAll<HTMLElement>(ROW) ?? [])].filter((r) => !(r as HTMLButtonElement).disabled);
  const close = () => { setOpen(false); btn.current?.focus(); };

  useEffect(() => {
    if (!open) return;
    (rows()[0] ?? menu.current)?.focus();
    const dismiss = () => { if (menu.current?.contains(document.activeElement)) btn.current?.focus(); setOpen(false); };
    return on([window, "pointerdown", ((e: PointerEvent) => { if (!menu.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) dismiss(); }) as EventListener, true], [window, "resize", dismiss]);
  }, [open]);

  return (
    <div className="relative shrink-0">
      <IconButton ref={btn} size="md" data-testid={`canvas-tool-${name}`} label={label} icon={Icon} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined} className="aria-expanded:bg-gray-800 aria-expanded:text-white"
        onClick={() => { setPlace(railMenuPlace(btn.current, side, menuHeight(items.length), 280)); setOpen((o) => !o); }} />
      {open && typeof document !== "undefined" && createPortal(
        <div
          ref={(el) => { menu.current = el; fade.ref(el); }} id={menuId} role="menu" aria-label={label} tabIndex={-1}
          data-testid={`canvas-${name}-menu`} data-hotkey-boundary data-more={fade.more || undefined} style={{ ...place, ...bottomFadeMask(fade.more) }}
          onKeyDown={(e) => {
            if (e.key === "Escape") { e.preventDefault(); return close(); }
            if (e.key === "Tab") return close();
            const list = rows(), idx = navIndex(e.key, list.indexOf(document.activeElement as HTMLElement), list.length, { vertical: true });
            if (idx !== null) { e.preventDefault(); list[idx]?.focus(); }
          }}
          className={cn(FLOAT_MENU, "fixed z-[65] w-[min(280px,calc(100vw-72px))] overflow-y-auto", settings && "grid grid-cols-2 gap-x-1")}
        >
          {settings && <p className="col-span-2 px-3 pt-1 pb-2 text-xs text-muted-foreground">Rail position</p>}
          {items.map((it) => {
            const shared = {
              tabIndex: -1, "data-testid": it.testId ?? `canvas-tool-${it.name}`, "aria-checked": it.checked, "aria-label": it.label, "aria-keyshortcuts": it.keys?.aria,
              disabled: it.disabled, onClick: () => { close(); it.onClick(); },
            };
            const icon = <span className="grid size-4 shrink-0 place-items-center [&_svg]:size-4" aria-hidden>{it.icon}</span>;
            if (it.radio) return <Button key={it.name} {...shared} role="menuitemradio" variant="quiet" className={cn(it.checked && SELECTED)}>{icon}{it.label}</Button>;
            return (
              <Row key={it.name} {...shared} role={it.checked === undefined ? "menuitem" : "menuitemcheckbox"}
                className={cn("group min-h-10 max-sm:min-h-11 pointer-coarse:min-h-11 disabled:opacity-50", settings && "col-span-2")}>
                {icon}
                <span className="min-w-0 flex-1">{it.text ?? (it.keys ? it.label.replace(/\s*\([^)]*\)$/, "") : it.label)}</span>
                {it.keys && <Shortcut shortcut={it.keys.show} className="shrink-0 text-xs tabular-nums group-hover:text-foreground" />}
                {!settings && it.checked && <Check aria-hidden className="size-4 shrink-0" />}
                {settings && it.checked !== undefined && <span aria-hidden className={cn("flex h-5 w-8 shrink-0 items-center rounded-control p-0.5", it.checked ? "justify-end bg-white" : "bg-gray-600")}><span className={cn("size-4 rounded-control", it.checked ? "bg-black" : "bg-white")} /></span>}
              </Row>
            );
          })}
        </div>,
        document.body,
      )}
    </div>
  );
}
