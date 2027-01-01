"use client";
import type { ReactElement, ReactNode } from "react";
import { flushSync } from "react-dom";
import { createContext, useContext, useEffect, useState } from "react";
import { Tooltip as Radix } from "radix-ui";
import { cn } from "@/lib/cn";

const Provided = createContext(false);
/** Which side hints open on. A vertical toolbar sets "right" so a hint does not cover the next tool. */
export const HintSide = createContext<"top" | "right" | "bottom" | "left">("top");

export function TooltipProvider({ children }: { children: ReactNode }) {
  return <Provided.Provider value><Radix.Provider disableHoverableContent delayDuration={50} skipDelayDuration={350}>{children}</Radix.Provider></Provided.Provider>;
}

export function Shortcut({ shortcut, className }: { shortcut: string; className?: string }) {
  const label = shortcut === "Escape" ? "Esc" : shortcut.replace("Meta+", "⌘").replace("Control+", "Ctrl+");
  return <kbd className={cn("font-sans text-muted-foreground", className)}>{label}</kbd>;
}

export function Tooltip({ label, shortcut, muted = false, instant, children }: { label: string; instant?: boolean; shortcut?: string; muted?: boolean; children: ReactElement }) {
  const provided = useContext(Provided), side = useContext(HintSide);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    // Unmount Radix's dismissable layer before its document capture handler cancels Escape.
    function dismissHint(event: KeyboardEvent) {
      if (event.key === "Escape") flushSync(() => setOpen(false));
    }
    window.addEventListener("keydown", dismissHint, true);
    return () => window.removeEventListener("keydown", dismissHint, true);
  }, [open]);
  const [theme, setTheme] = useState<string>();
  // A body portal escapes canvas transforms and clipped scroll areas. Preserve a local theme.
  function rememberTheme(trigger: HTMLElement) {
    const owner = trigger.closest(".theme-light, .theme-dark");
    setTheme(owner?.classList.contains("theme-light") ? "theme-light" : "theme-dark");
  }
  const hint = (
    <Radix.Root delayDuration={instant ? 0 : undefined} open={open && !muted} onOpenChange={setOpen}>
      <Radix.Trigger asChild aria-keyshortcuts={shortcut} onPointerEnter={e => rememberTheme(e.currentTarget)}
        onFocus={e => {
          if (e.currentTarget.matches(":focus-visible")) rememberTheme(e.currentTarget);
          else e.preventDefault();
        }}>
        {children}
      </Radix.Trigger>
      {/* The browser paints only the full-screen element and its children. */}
      <Radix.Portal container={open ? document.fullscreenElement : null}>
        <Radix.Content side={side} sideOffset={8} collisionPadding={8}
          className={cn(theme, "ui-tooltip pointer-events-none inner-rim flex items-center gap-2 rounded-row bg-raised px-3 py-2 text-xs text-white")}>
          {label}
          {shortcut && <Shortcut shortcut={shortcut} />}
        </Radix.Content>
      </Radix.Portal>
    </Radix.Root>
  );
  return provided ? hint : <TooltipProvider>{hint}</TooltipProvider>;
}
