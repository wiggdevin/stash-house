import type { ItemSummary } from "@stash/schema";

export const COLOR_BUCKETS = [
  { id: "red", label: "Red", swatch: "#E5484D" }, { id: "orange", label: "Orange", swatch: "#F76B15" },
  { id: "yellow", label: "Yellow", swatch: "#FFD60A" }, { id: "green", label: "Green", swatch: "#30A46C" },
  { id: "teal", label: "Teal", swatch: "#12A594" }, { id: "blue", label: "Blue", swatch: "#3E46FF" },
  { id: "purple", label: "Purple", swatch: "#8E4EC6" }, { id: "pink", label: "Pink", swatch: "#F91880" },
  { id: "brown", label: "Brown", swatch: "#8D5B3C" }, { id: "white", label: "White", swatch: "#FDFDFD" },
  { id: "gray", label: "Gray", swatch: "#7B7B7B" }, { id: "black", label: "Black", swatch: "#0A0A0A" },
] as const;
export type ColorBucket = (typeof COLOR_BUCKETS)[number]["id"];

export function hexToHsl(hex: string): { h: number; s: number; l: number } | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const v = m[1]!.length === 3 ? m[1]!.replace(/./g, "$&$&") : m[1]!;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16) / 255) as [number, number, number];
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  const raw = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: (raw * 60 + 360) % 360, s, l };
}

export function bucketOf(hex: string): ColorBucket | null {
  const c = hexToHsl(hex);
  if (!c) return null;
  const { h, s, l } = c;
  if (l <= 0.12) return "black";
  if (l >= 0.92) return "white";
  if (s < 0.15) return l < 0.25 ? "black" : l > 0.85 ? "white" : "gray";
  if (h >= 15 && h < 45 && l < 0.45) return "brown";
  return h < 12 || h >= 345 ? "red" : h < 40 ? "orange" : h < 66 ? "yellow" : h < 160 ? "green" : h < 195 ? "teal" : h < 255 ? "blue" : h < 290 ? "purple" : "pink";
}

export const matchesColor = (summary: Pick<ItemSummary, "colors">, bucket: ColorBucket) => summary.colors.some((hex) => bucketOf(hex) === bucket);
