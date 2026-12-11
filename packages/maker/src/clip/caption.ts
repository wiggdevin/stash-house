import type { ClipOverlay, FontFamilyItem } from "@stash/schema";

export const CAPTION_FALLBACK = '"Helvetica Neue", Helvetica, Arial, sans-serif';
export const CAPTION_WIDTH = "88%";
export const CAPTION_LINE_HEIGHT = 1.15;
export const CAPTION_WEIGHT = 500;

export const captionPadding = ({ width, height }: { width: number; height: number }) => Math.round(Math.min(width, height) * 0.07);
export const captionAlign = (position: ClipOverlay["position"]) => position === "top" ? "flex-start" : position === "bottom" ? "flex-end" : "center";
export const captionShadow = (px: (value: number) => string) => `0 ${px(1)} ${px(2)} rgba(0,0,0,.45),0 0 ${px(18)} rgba(0,0,0,.25)`;

/** Select the same local face in the clip preview and the encoder. */
export function captionFontFile(files: FontFamilyItem["payload"]["files"]) {
  return files.find((file) => file.style === "normal" && file.media.root !== "remote") ?? files.find((file) => file.media.root !== "remote");
}
