"use client";
import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import type { ActionButtonProps } from "./Button";
import { Button } from "./Button";

export function Swatch({ color }: { color: string }) {
  return <span aria-hidden className="size-6 rounded-control border border-white/30" style={{ backgroundColor: color }} />;
}

export function FilterChip({ selected, ...props }: Omit<ActionButtonProps, "variant" | "size"> & { selected: boolean }) {
  return <Button {...props} size="sm" variant={selected ? "primary" : "secondary"} aria-pressed={selected} />;
}

const reveal = { block: "nearest", inline: "nearest", container: "nearest" } as const;

export function FilterRow({ label, children, navigation }: {
  label: string; children: ReactNode; navigation?: RefObject<HTMLDivElement | null>;
}) {
  const local = useRef<HTMLDivElement>(null), ref = navigation ?? local;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      el.toggleAttribute("data-left", el.scrollLeft > 1);
      el.toggleAttribute("data-right", el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
    };
    update();
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    resize?.observe(el);
    if (el.firstElementChild) resize?.observe(el.firstElementChild);
    el.addEventListener("scroll", update);
    return () => { resize?.disconnect(); el.removeEventListener("scroll", update); };
  }, [ref]);
  return (
    <fieldset aria-label={label} className="min-w-0 flex-1"
      onFocus={e => e.target.scrollIntoView?.(reveal)}>
      <div ref={ref} role={navigation ? "navigation" : undefined} aria-label={navigation && label} className="ui-filters overflow-x-auto overscroll-x-contain">
        <div className="flex w-max items-center gap-2 p-1 whitespace-nowrap">{children}</div>
      </div>
    </fieldset>
  );
}
