import type { Transition } from "motion/react";

export const EO = [0.23, 1, 0.32, 1] as const;
export const CLOSE = { duration: 0.25, ease: [0.3, 0, 0, 1] } as const;
export const SIZE = { type: "spring", stiffness: 384.16, damping: 25.48 } as const;
export const RISE = { type: "spring", stiffness: 635.04, damping: 22.68 } as const;
export const SHEET = { type: "spring", stiffness: 384.16, damping: 39.2 } as const;
export const FLY = { type: "spring", stiffness: 170, damping: 22 } as const;
export const SHELL = { duration: 0.35, ease: [0.3, 0, 0, 1] } as const;
export const REDUCED = { duration: 0.12, ease: "linear" } as const;

type Target = Record<string, number | string>;
export interface Variant { initial: Target | false; animate: Target; exit: Target; transition: Transition; exitTransition: Transition; }
const fade = (t: Transition = REDUCED, exitTransition: Transition = t): Variant => ({ initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 }, transition: t, exitTransition });

export const panelMotion = (reduced: boolean, via: "pointer" | "key" = "pointer"): Variant =>
  reduced || via === "key"
    ? fade(reduced ? REDUCED : { duration: 0.1, ease: "linear" }, reduced ? REDUCED : CLOSE)
    : { initial: { opacity: 0, scale: 0.05, y: 35 }, animate: { opacity: 1, scale: 1, y: 0 }, exit: { opacity: 0, scale: 0.05, y: 35 }, transition: { scale: SIZE, y: RISE, opacity: { duration: 0.12, ease: "linear" } }, exitTransition: CLOSE };

export const sheetMotion = (reduced: boolean): Variant =>
  reduced ? fade() : { initial: { y: "100%" }, animate: { opacity: 1, scale: 1, y: 0 }, exit: { y: "100%" }, transition: SHEET, exitTransition: CLOSE };

export const swapMotion = (reduced: boolean): Variant => fade(reduced ? REDUCED : { duration: 0.14, ease: EO });
export const shellLayout = (reduced: boolean): Transition => (reduced ? { duration: 0 } : SHELL);
export const growLayout = (reduced: boolean): Transition => (reduced ? { duration: 0 } : { duration: 0.35, ease: EO });
export const pinLayout = (reduced: boolean): Transition => (reduced ? { duration: 0 } : SIZE);
export const scrimTransition = (reduced: boolean): Transition => (reduced ? REDUCED : { duration: 0.35, ease: EO });

export const slotMotion = (reduced: boolean, from: number, to: number | "auto"): Variant =>
  reduced
    ? { initial: { opacity: 0, height: to }, animate: { opacity: 1, height: to }, exit: { opacity: 0 }, transition: { opacity: REDUCED, height: { duration: 0 } }, exitTransition: REDUCED }
    : { initial: { height: from }, animate: { height: to }, exit: { height: 0 }, transition: growLayout(false), exitTransition: CLOSE };

export const stubMotion = (reduced: boolean, i: number): Variant =>
  reduced ? fade() : { initial: { opacity: 0, scale: 0.96, y: 4 }, animate: { opacity: 1, scale: 1, y: 0 }, exit: { opacity: 0, scale: 0.96 }, transition: { duration: 0.18, ease: EO, delay: Math.min(i, 4) * 0.03 }, exitTransition: { duration: 0.12, ease: EO } };

export const cardMotion = (reduced: boolean, i: number): Variant =>
  reduced ? fade() : { initial: { opacity: 0, y: 8, scale: 0.98 }, animate: { opacity: 1, y: 0, scale: 1 }, exit: { opacity: 0 }, transition: { duration: 0.22, ease: EO, delay: Math.min(i, 5) * 0.04 }, exitTransition: { duration: 0.12, ease: EO } };

export const motionProps = (v: Variant) => ({ initial: v.initial, animate: v.animate, exit: { ...v.exit, transition: v.exitTransition }, transition: v.transition });
