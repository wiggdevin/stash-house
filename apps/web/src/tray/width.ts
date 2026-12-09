/** Tray v2 dock width: clamped to TRAY_WIDTH, kept per viewer in localStorage (a convenience; never required). */
import { TRAY_WIDTH } from "@stash/schema";

export const TRAY_WIDTH_KEY = "stash.tray.width";
export const TRAY_WIDTH_STEP = 16;

export function clampTrayWidth(px: number): number {
  if (!Number.isFinite(px)) return TRAY_WIDTH.default;
  return Math.round(Math.min(TRAY_WIDTH.max, Math.max(TRAY_WIDTH.min, px)));
}

export function readTrayWidth(): number {
  try {
    const raw = window.localStorage.getItem(TRAY_WIDTH_KEY);
    return raw === null ? TRAY_WIDTH.default : clampTrayWidth(Number(raw));
  } catch {
    return TRAY_WIDTH.default;
  }
}

export function writeTrayWidth(px: number): void {
  try {
    window.localStorage.setItem(TRAY_WIDTH_KEY, String(clampTrayWidth(px)));
  } catch {
    // Private window or blocked storage: the width just resets next time.
  }
}

/** Keyboard on the resize handle: arrows move 16px (Shift: 64px), Home/End jump to the bounds. Null = not ours. */
export function keyWidth(width: number, key: string, shift: boolean): number | null {
  const step = shift ? TRAY_WIDTH_STEP * 4 : TRAY_WIDTH_STEP;
  if (key === "ArrowRight") return clampTrayWidth(width + step);
  if (key === "ArrowLeft") return clampTrayWidth(width - step);
  if (key === "Home") return TRAY_WIDTH.min;
  if (key === "End") return TRAY_WIDTH.max;
  return null;
}

/** Tile columns for a width: 2 up to 399px, 3 up to 559px, then 4. */
export const trayColumns = (width: number): number => (width < 400 ? 2 : width < 560 ? 3 : 4);
