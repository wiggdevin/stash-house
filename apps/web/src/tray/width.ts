import { TRAY_WIDTH } from "@stash/schema";

export const TRAY_WIDTH_KEY = "stash.tray.width";
export const clampTrayWidth = (px: number) => (Number.isFinite(px) ? Math.round(Math.min(TRAY_WIDTH.max, Math.max(TRAY_WIDTH.min, px))) : TRAY_WIDTH.default);

export function readTrayWidth(): number {
  try {
    const raw = window.localStorage.getItem(TRAY_WIDTH_KEY);
    return raw === null ? TRAY_WIDTH.default : clampTrayWidth(Number(raw));
  } catch { return TRAY_WIDTH.default; }
}

export function writeTrayWidth(px: number): void {
  try { window.localStorage.setItem(TRAY_WIDTH_KEY, String(clampTrayWidth(px))); } catch {}
}

export function keyWidth(width: number, key: string, shift: boolean): number | null {
  const step = shift ? 64 : 16;
  if (key === "ArrowRight") return clampTrayWidth(width + step);
  if (key === "ArrowLeft") return clampTrayWidth(width - step);
  if (key === "Home") return TRAY_WIDTH.min;
  if (key === "End") return TRAY_WIDTH.max;
  return null;
}

export const trayColumns = (width: number) => (width < 400 ? 2 : width < 560 ? 3 : 4);
