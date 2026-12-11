/**
 * Dock motion constants (owner: Agent-B; dock.md §7, §12). Springs are Savee's pill and panel tokens; the pill shell
 * widens on a tween with no overshoot (§12 item 10). Every variant is a pure function of `reduced`, so tests check the
 * data: under reduced motion every enter and exit is opacity only, 120ms linear, with no delay.
 */
import type { Transition } from "motion/react";

export const EO = [0.23, 1, 0.32, 1] as const;
export const CLOSE = { duration: 0.25, ease: [0.3, 0, 0, 1] } as const;
export const SIZE = { type: "spring", stiffness: 384.16, damping: 25.48 } as const;
export const RISE = { type: "spring", stiffness: 635.04, damping: 22.68 } as const;
export const SHEET = { type: "spring", stiffness: 384.16, damping: 39.2 } as const;
export const FLY = { type: "spring", stiffness: 170, damping: 22 } as const;
/** The pill shell: a tween with no overshoot (§12 item 10). */
export const SHELL = { duration: 0.35, ease: [0.3, 0, 0, 1] } as const;
export const REDUCED = { duration: 0.12, ease: "linear" } as const;

type Target = Record<string, number | string>;
export interface Variant {
  initial: Target | false;
  animate: Target;
  exit: Target;
  transition: Transition;
  exitTransition: Transition;
}

/** The floating panel (S1–S5 at 1440): grows out of the pill centre, origin 50% 100%; closes back into it. */
export function panelMotion(reduced: boolean, via: "pointer" | "key" = "pointer"): Variant {
  if (reduced || via === "key") {
    const t = reduced ? REDUCED : ({ duration: 0.1, ease: "linear" } as const);
    return { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 }, transition: t, exitTransition: reduced ? REDUCED : CLOSE };
  }
  return {
    initial: { opacity: 0, scale: 0.05, y: 35 },
    animate: { opacity: 1, scale: 1, y: 0 },
    exit: { opacity: 0, scale: 0.05, y: 35 },
    transition: { scale: SIZE, y: RISE, opacity: { duration: 0.12, ease: "linear" } },
    exitTransition: CLOSE,
  };
}

/**
 * The 390 sheet: slides up from its own height, welded to the pill (no overshoot). Its target also holds the panel's
 * opacity and scale (no-ops on a sheet open): a restore that lands while the focus panel still grows swaps these
 * variants in, and a value left out of the target would stop at its half-grown size (W1-C).
 */
export function sheetMotion(reduced: boolean): Variant {
  if (reduced) return { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 }, transition: REDUCED, exitTransition: REDUCED };
  return { initial: { y: "100%" }, animate: { opacity: 1, scale: 1, y: 0 }, exit: { y: "100%" }, transition: SHEET, exitTransition: CLOSE };
}

/** Content that swaps inside the pill (capsule ↔ composer ↔ working): a zero-delay crossfade (§12 item 6). */
export function swapMotion(reduced: boolean): Variant {
  const t = reduced ? REDUCED : ({ duration: 0.14, ease: EO } as const);
  return { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 }, transition: t, exitTransition: t };
}

/** The pill shell's layout transition: none under reduced motion (it jumps), the shell tween otherwise. */
export const shellLayout = (reduced: boolean): Transition => (reduced ? { duration: 0 } : SHELL);
/** Panel growth (S1 → S3/S5) with Motion `layout`, .35s ease-out (§12 item 3). */
export const growLayout = (reduced: boolean): Transition => (reduced ? { duration: 0 } : { duration: 0.35, ease: EO });
/**
 * The thread slot (header + messages) of the floating panel. Its real height grows on the growLayout clock and folds
 * down on CLOSE, with the tray in flow under it, so the panel bottom and the tray never move and nothing is scaled
 * (§12 items 2–3; a projected `layout` grow starts from the small box and puts the header over the tray). Under
 * reduced motion the height jumps and only opacity fades.
 */
export function slotMotion(reduced: boolean, from: number, to: number | "auto"): Variant {
  if (reduced)
    return { initial: { opacity: 0, height: to }, animate: { opacity: 1, height: to }, exit: { opacity: 0 }, transition: { opacity: REDUCED, height: { duration: 0 } }, exitTransition: REDUCED };
  return { initial: { height: from }, animate: { height: to }, exit: { height: 0 }, transition: growLayout(false), exitTransition: CLOSE };
}
/** Pin and unpin: one clock on SIZE for scale and translate (§7). */
export const pinLayout = (reduced: boolean): Transition => (reduced ? { duration: 0 } : SIZE);

/** Stubs entering the tray: opacity, scale .96, y 4; 180ms EO, stagger 30ms (max 5). */
export function stubMotion(reduced: boolean, i: number): Variant {
  if (reduced) return { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 }, transition: REDUCED, exitTransition: REDUCED };
  return {
    initial: { opacity: 0, scale: 0.96, y: 4 },
    animate: { opacity: 1, scale: 1, y: 0 },
    exit: { opacity: 0, scale: 0.96 },
    transition: { duration: 0.18, ease: EO, delay: Math.min(i, 4) * 0.03 },
    exitTransition: { duration: 0.12, ease: EO },
  };
}

/** Result cards landing: opacity, y 8, scale .98; 220ms EO, stagger 40ms (max 6). */
export function cardMotion(reduced: boolean, i: number): Variant {
  if (reduced) return { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 }, transition: REDUCED, exitTransition: REDUCED };
  return {
    initial: { opacity: 0, y: 8, scale: 0.98 },
    animate: { opacity: 1, y: 0, scale: 1 },
    exit: { opacity: 0 },
    transition: { duration: 0.22, ease: EO, delay: Math.min(i, 5) * 0.04 },
    exitTransition: { duration: 0.12, ease: EO },
  };
}

/** The bottom scrim at 1440 in S1–S5: .35s EO fade. */
export const scrimTransition = (reduced: boolean): Transition => (reduced ? REDUCED : { duration: 0.35, ease: EO });

/** Spread a Variant onto a motion element: the exit carries its own transition. */
export function motionProps(v: Variant) {
  return { initial: v.initial, animate: v.animate, exit: { ...v.exit, transition: v.exitTransition }, transition: v.transition };
}
