import { defaultTextColor } from "@stash/doc";
import { SHOT_DEFAULTS, type FrameNode } from "@stash/schema";
import { memo } from "react";
import { cameraLabel, shotTypeLabel } from "./labels";
import { formatS } from "./model";

const CAPTION_SHARE = 0.1, META_SHARE = 0.08;
export const SHOT_FACE_MIN_PX = 7;

const short = (f: Pick<FrameNode, "width" | "height">) => Math.min(f.width, f.height);
export const shotFaceMinZoom = (f: Pick<FrameNode, "width" | "height">) => SHOT_FACE_MIN_PX / (short(f) * CAPTION_SHARE);
export const shotMetaMinZoom = (f: Pick<FrameNode, "width" | "height">) => SHOT_FACE_MIN_PX / (short(f) * META_SHARE);

export type ShotFaceLevel = "none" | "caption" | "full";
export const shotFaceLevel = (f: Pick<FrameNode, "width" | "height">, zoom: number): ShotFaceLevel =>
  zoom < shotFaceMinZoom(f) ? "none" : zoom < shotMetaMinZoom(f) ? "caption" : "full";

let page: number[] | null = null;
function seenFill(background: string | null): string | null {
  if (!background || !/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(background)) return background;
  if (!page) {
    const v = typeof document === "undefined" ? [] : getComputedStyle(document.documentElement).getPropertyValue("--page").trim().split(/\s+/).map(Number);
    page = v.length === 3 && v.every(Number.isFinite) ? v : [14, 14, 14];
  }
  const a = background.length === 9 ? parseInt(background.slice(7), 16) / 255 : 1;
  return "#" + [1, 3, 5].map((i, j) => Math.round(parseInt(background.slice(i, i + 2), 16) * a + page![j]! * (1 - a)).toString(16).padStart(2, "0")).join("");
}

export const ShotFace = memo(function ShotFace({ frame: f, level }: { frame: FrameNode; level: Exclude<ShotFaceLevel, "none"> }) {
  const s = short(f), caption = f.shotCaption ?? SHOT_DEFAULTS.shotCaption;
  const meta = [shotTypeLabel(f.shotType ?? SHOT_DEFAULTS.shotType), cameraLabel(f.shotCamera ?? SHOT_DEFAULTS.shotCamera), formatS(f.shotDurationS ?? SHOT_DEFAULTS.shotDurationS)].join(" · ");
  return (
    <div data-testid={`sb-face-${f.id}`} aria-hidden className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center" style={{ padding: s * 0.06, gap: s * 0.03, color: defaultTextColor(seenFill(f.background)) }}>
      <p data-testid={`sb-face-caption-${f.id}`} className="line-clamp-3 max-w-full font-medium break-words" style={{ fontSize: s * CAPTION_SHARE, lineHeight: 1.15, opacity: caption ? 1 : 0.45 }}>{caption || "No caption"}</p>
      {level === "full" && <p data-testid={`sb-face-meta-${f.id}`} className="line-clamp-2 max-w-full break-words tabular-nums" style={{ fontSize: s * META_SHARE, lineHeight: 1.2, opacity: 0.85 }}>{meta}</p>}
    </div>
  );
});
