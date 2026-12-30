import { fontFileWeight, weightDistance, type ClipOverlay, type FontFamilyItem } from "@stash/schema";

export const CAPTION_FALLBACK = '"Helvetica Neue", Helvetica, Arial, sans-serif';
export const CAPTION_WIDTH = "88%";
export const CAPTION_LINE_HEIGHT = 1.15;
export const CAPTION_WEIGHT = 500;

export const captionPadding = ({ width, height }: { width: number; height: number }) => Math.round(Math.min(width, height) * 0.07);
export const captionAlign = (position: ClipOverlay["position"]) => position === "top" ? "flex-start" : position === "bottom" ? "flex-end" : "center";
export const captionShadow = (px: (value: number) => string) => `0 ${px(1)} ${px(2)} rgba(0,0,0,.45),0 0 ${px(18)} rgba(0,0,0,.25)`;

/** Select the same local face in the clip preview and the encoder: the upright one closest to the caption weight. */
export function captionFontFile({ files, axes }: Pick<FontFamilyItem["payload"], "files" | "axes">) {
  const local = files.filter((file) => file.media.root !== "remote"), upright = local.filter((file) => file.style === "normal");
  const far = (file: (typeof files)[number]) => weightDistance(fontFileWeight(file, axes), CAPTION_WEIGHT);
  return [...(upright.length ? upright : local)].sort((a, b) => far(a) - far(b))[0];
}
