"use client";
import { useEffect, useRef, type ReactNode } from "react";
import type { ActionButtonProps } from "./Button";
import { Button } from "./Button";

export function FilterChip({ selected, ...props }: Omit<ActionButtonProps, "variant" | "size"> & { selected: boolean }) {
  return <Button {...props} size="sm" variant={selected ? "primary" : "secondary"} aria-pressed={selected} />;
}

export function FilterRow({ label, children }: { label: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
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
  }, []);
  return (
    <fieldset aria-label={label} className="min-w-0"
      onFocus={e => e.target.scrollIntoView?.({ block: "nearest", inline: "nearest" })}>
      <div ref={ref} className="ui-filters overflow-x-auto overscroll-x-contain">
        <div className="flex w-max gap-2 p-1">{children}</div>
      </div>
    </fieldset>
  );
}
