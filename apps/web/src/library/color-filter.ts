/**
 * Colour filter for the grid toolbar (owner: A), after Savee's palette icon above the grid (board-1440.png).
 * Items carry arbitrary hex colours (library.json `colors`), so each hex is sorted into the nearest of a few
 * named buckets by hue, saturation and lightness. An item matches a bucket when any of its colours falls in it.
 * Pure functions: no React, no fetch.
 */
import type { ItemSummary } from "@stash/schema";

export const COLOR_BUCKETS = [
  { id: "red", label: "Red", swatch: "#E5484D" },
  { id: "orange", label: "Orange", swatch: "#F76B15" },
  { id: "yellow", label: "Yellow", swatch: "#FFD60A" },
  { id: "green", label: "Green", swatch: "#30A46C" },
  { id: "teal", label: "Teal", swatch: "#12A594" },
  { id: "blue", label: "Blue", swatch: "#3E46FF" },
  { id: "purple", label: "Purple", swatch: "#8E4EC6" },
  { id: "pink", label: "Pink", swatch: "#F91880" },
  { id: "brown", label: "Brown", swatch: "#8D5B3C" },
  { id: "white", label: "White", swatch: "#FDFDFD" },
  { id: "gray", label: "Gray", swatch: "#7B7B7B" },
  { id: "black", label: "Black", swatch: "#0A0A0A" },
] as const;

export type ColorBucket = (typeof COLOR_BUCKETS)[number]["id"];

export function isColorBucket(v: unknown): v is ColorBucket {
  return typeof v === "string" && COLOR_BUCKETS.some((b) => b.id === v);
}

/** HSL from "#rgb" or "#rrggbb" (h 0..360, s and l 0..1), or null when the string is not a hex colour. */
export function hexToHsl(hex: string): { h: number; s: number; l: number } | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  let v = m[1]!;
  if (v.length === 3) v = v.split("").map((c) => c + c).join("");
  const r = parseInt(v.slice(0, 2), 16) / 255;
  const g = parseInt(v.slice(2, 4), 16) / 255;
  const b = parseInt(v.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return { h, s, l };
}

/** The bucket one hex colour belongs to, or null for a string that is not a hex colour. */
export function bucketOf(hex: string): ColorBucket | null {
  const c = hexToHsl(hex);
  if (!c) return null;
  const { h, s, l } = c;
  if (l <= 0.12) return "black";
  if (l >= 0.92) return "white";
  if (s < 0.15) return l < 0.25 ? "black" : l > 0.85 ? "white" : "gray";
  // Dark, warm, muted hues read as brown rather than orange or red.
  if (h >= 15 && h < 45 && l < 0.45) return "brown";
  if (h < 12 || h >= 345) return "red";
  if (h < 40) return "orange";
  if (h < 66) return "yellow";
  if (h < 160) return "green";
  if (h < 195) return "teal";
  if (h < 255) return "blue";
  if (h < 290) return "purple";
  return "pink";
}

export function matchesColor(summary: Pick<ItemSummary, "colors">, bucket: ColorBucket): boolean {
  return summary.colors.some((hex) => bucketOf(hex) === bucket);
}
