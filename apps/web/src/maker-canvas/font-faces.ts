import { fontFamilyFor } from "@/maker/node-css";
import { mediaUrl, type FontFace, type FontFamilyItem, type StashItem } from "@stash/schema";

const WEIGHT_WORDS: [RegExp, number][] = [
  [/hairline|thin/i, 100], [/extra\s*light|ultra\s*light/i, 200], [/semi\s*bold|demi\s*bold/i, 600], [/extra\s*bold|ultra\s*bold/i, 800],
  [/light/i, 300], [/medium/i, 500], [/black|heavy/i, 900], [/bold/i, 700],
];

export function labelWeight(label: string): number {
  for (const [re, w] of WEIGHT_WORDS) if (re.test(label)) return w;
  return 400;
}

const clampWeight = (n: number) => Math.min(1000, Math.max(1, Math.round(n)));

export function fontFacesFor(item: StashItem): FontFace[] {
  if (item.kind !== "font-family") return [];
  const payload = (item as FontFamilyItem).payload;
  const wght = payload.axes?.find((a) => a.tag === "wght");
  return (payload.files ?? [])
    .filter((f) => f.media && f.media.root !== "remote")
    .map((f) => ({
      itemId: item.id, family: fontFamilyFor(item.id), url: mediaUrl(f.media),
      weight: f.variable ? (wght ? `${clampWeight(wght.min)} ${clampWeight(wght.max)}` : "1 1000") : String(labelWeight(f.label)),
      style: f.style === "italic" ? ("italic" as const) : ("normal" as const),
    }));
}
