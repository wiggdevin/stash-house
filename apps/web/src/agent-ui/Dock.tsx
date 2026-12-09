"use client";
/**
 * Dock frame (owner: Agent-B; DESIGN.md "Agent layer patterns"): fixed right panel about 400px wide, gray-950 with a
 * 1px gray-800 rule on its left, full screen below 640px; slides in with duration-slide and ease-out-expo (no motion
 * under reduced motion). Portalled to <body>: the canvas host's native wheel listener would otherwise pan the canvas
 * instead of scrolling the thread. React events still bubble through the portal to the host, so pointer and key events
 * stop here, and page hotkeys ignore keys pressed inside it (data-hotkey-boundary). Escape inside the dock closes it.
 * When it holds Tab (trap) it is a modal dialog for assistive tech; focus goes back to the opener on close.
 */
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useFocusTrap } from "@/library/focus-trap";
import { cn } from "@/lib/cn";

export function Dock({
  label,
  onClose,
  trap = false,
  children,
  className,
}: {
  label: string;
  onClose: () => void;
  /** Hold Tab inside (full-screen dock, or over the item modal whose own trap would pull focus back). */
  trap?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLElement>(null);
  // The opener as seen at the first render: the chat composer's autofocus runs before any effect here could look.
  const opener = useRef<HTMLElement | null>(typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const reduce = useReducedMotion();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  useFocusTrap(ref, trap && mounted, opener);
  // Untrapped docks return focus too, when closing left it nowhere (the dock's content was just removed).
  useEffect(
    () => () => {
      const to = opener.current;
      const lost = !document.activeElement || document.activeElement === document.body;
      if (lost && to?.isConnected) to.focus({ preventScroll: true });
    },
    [],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !ref.current?.contains(document.activeElement)) return;
      e.stopPropagation();
      e.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose, mounted]);

  if (!mounted) return null;
  return createPortal(
    <motion.aside
      ref={ref}
      role={trap ? "dialog" : "complementary"}
      aria-modal={trap ? true : undefined}
      aria-label={label}
      data-hotkey-boundary=""
      data-testid="agent-dock"
      tabIndex={-1}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      initial={reduce ? false : { x: "100%" }}
      animate={{ x: 0 }}
      transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
      className={cn(
        "fixed inset-0 z-[60] flex flex-col bg-gray-950 text-foreground outline-none sm:inset-y-0 sm:right-0 sm:left-auto sm:w-[400px] sm:border-l sm:border-gray-800",
        className,
      )}
    >
      {children}
    </motion.aside>,
    document.body,
  );
}

/** Hold Tab inside the dock when it is full screen (below 640px) or sits over `over` (the item modal); kept live while open. */
export function useDockTrap(open: boolean, over?: string): boolean {
  const [trap, setTrap] = useState(false);
  useEffect(() => {
    if (!open) return;
    const check = () => setTrap(window.innerWidth < 640 || (!!over && !!document.querySelector(over)));
    check();
    window.addEventListener("resize", check);
    const watch = over ? new MutationObserver(check) : null;
    watch?.observe(document.body, { childList: true, subtree: true });
    return () => {
      window.removeEventListener("resize", check);
      watch?.disconnect();
    };
  }, [open, over]);
  return trap;
}
