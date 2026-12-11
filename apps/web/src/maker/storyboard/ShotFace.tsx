/**
 * The face of an empty storyboard shot (W1-A): its caption, shot type, camera and length drawn on the frame itself, so
 * a board reads when zoomed out. Canvas chrome only: FrameLayer draws it in place of the drop hint; it is not a node,
 * not stored in the doc and not in any export. Sizes are shares of the frame's short side (world px), so it scales
 * with the frame and the zoom like frame text. Text colour follows the fill as seen on the canvas: the fill is
 * composited over the canvas background (`--page`) before `defaultTextColor` picks light or dark (fix batch 1, WARN 5).
 * Each line goes away when it would be under SHOT_FACE_MIN_PX on screen: the detail line first, then the whole face.
 */
import { defaultTextColor } from "@stash/doc";
import { SHOT_DEFAULTS, type FrameNode } from "@stash/schema";
import { memo } from "react";
import { cameraLabel, shotTypeLabel } from "./labels";
import { formatS } from "./model";

/** Caption and detail line heights as a share of the frame's short side (fix batch 1, WARN 4). */
const CAPTION_SHARE = 0.1;
const META_SHARE = 0.08;
/**
 * The floor of each line in screen px. For the 1080-short-side presets (sb-wide, sb-vertical, sb-square) the caption
 * shows from zoom 7 / 108 ≈ 0.065 and the detail from 7 / 86.4 ≈ 0.081; for sb-scope (804) ≈ 0.087 and ≈ 0.109.
 */
export const SHOT_FACE_MIN_PX = 7;

const short = (f: Pick<FrameNode, "width" | "height">) => Math.min(f.width, f.height);
/** The lowest zoom at which this frame's face (its caption) is drawn. */
export const shotFaceMinZoom = (f: Pick<FrameNode, "width" | "height">) => SHOT_FACE_MIN_PX / (short(f) * CAPTION_SHARE);
/** The lowest zoom at which the detail line (type · camera · length) is drawn. */
export const shotMetaMinZoom = (f: Pick<FrameNode, "width" | "height">) => SHOT_FACE_MIN_PX / (short(f) * META_SHARE);

export type ShotFaceLevel = "none" | "caption" | "full";
export const shotFaceLevel = (f: Pick<FrameNode, "width" | "height">, zoom: number): ShotFaceLevel =>
  zoom < shotFaceMinZoom(f) ? "none" : zoom < shotMetaMinZoom(f) ? "caption" : "full";

/** The canvas background (`--page`, an "r g b" triplet), read once; the dark page #0e0e0e where it is not set. */
let page: number[] | null = null;
function canvasPage(): number[] {
  if (!page) {
    const v = typeof document === "undefined" ? [] : getComputedStyle(document.documentElement).getPropertyValue("--page").trim().split(/\s+/).map(Number);
    page = v.length === 3 && v.every((n) => Number.isFinite(n)) ? v : [14, 14, 14];
  }
  return page;
}

/** The fill as seen on the canvas: a part-transparent fill composited over the page, as a solid #rrggbb. */
function seenFill(background: string | null): string | null {
  if (!background || !/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(background)) return background;
  const a = background.length === 9 ? parseInt(background.slice(7), 16) / 255 : 1;
  const bg = canvasPage();
  return "#" + [1, 3, 5].map((i, j) => Math.round(parseInt(background.slice(i, i + 2), 16) * a + bg[j]! * (1 - a)).toString(16).padStart(2, "0")).join("");
}

export const ShotFace = memo(function ShotFace({ frame: f, level }: { frame: FrameNode; level: Exclude<ShotFaceLevel, "none"> }) {
  const s = short(f);
  const caption = f.shotCaption ?? SHOT_DEFAULTS.shotCaption;
  const meta = [shotTypeLabel(f.shotType ?? SHOT_DEFAULTS.shotType), cameraLabel(f.shotCamera ?? SHOT_DEFAULTS.shotCamera), formatS(f.shotDurationS ?? SHOT_DEFAULTS.shotDurationS)].join(" · ");
  return (
    <div
      data-testid={`sb-face-${f.id}`}
      aria-hidden
      className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center"
      style={{ padding: s * 0.06, gap: s * 0.03, color: defaultTextColor(seenFill(f.background)) }}
    >
      <p data-testid={`sb-face-caption-${f.id}`} className="line-clamp-3 max-w-full font-medium break-words" style={{ fontSize: s * CAPTION_SHARE, lineHeight: 1.15, opacity: caption ? 1 : 0.45 }}>
        {caption || "No caption"}
      </p>
      {level === "full" && (
        <p data-testid={`sb-face-meta-${f.id}`} className="line-clamp-2 max-w-full break-words tabular-nums" style={{ fontSize: s * META_SHARE, lineHeight: 1.2, opacity: 0.85 }}>
          {meta}
        </p>
      )}
    </div>
  );
});
