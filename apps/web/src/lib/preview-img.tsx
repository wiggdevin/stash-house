"use client";
import { createContext, useContext, useState, type ComponentPropsWithRef, type DragEvent, type ReactNode } from "react";
import { mediaPreviewSet, type MediaPreviewWidth } from "@stash/schema";
import { useScopedPath } from "@/lib/auth/scoped-tags";

/**
 * A cover shown small: grid tiles, list rows, strips. The browser picks a server preview (`?w=`, WebP) from `srcSet`
 * by `sizes`; the original stays the `data-original` and the drag-out payload. When a preview fails, the image falls
 * back to the original once; when that fails too, `onFail` runs (the caller shows its placeholder).
 *
 * Only for small covers. The item's main picture, zoom, crop, download, canvas nodes, export, agents, MCP, extension,
 * search by image and copy keep originals and do not use this.
 */

/** CSS width the surrounding tile has, when the layout knows it (the masonry grid does). */
export const PreviewWidthContext = createContext<number | null>(null);

/** The library's media version token (server: media-version.ts), so library preview URLs can be cached for long. */
export const MediaVersionContext = createContext<string | null>(null);
export const MediaVersionProvider = ({ value, children }: { value: string | null; children: ReactNode }) =>
  <MediaVersionContext.Provider value={value}>{children}</MediaVersionContext.Provider>;
export const useMediaVersion = () => useContext(MediaVersionContext);

type Props = Omit<ComponentPropsWithRef<"img">, "src" | "srcSet" | "sizes" | "onError"> & {
  /** The original's URL. A remote URL, a GIF, an SVG, a video or a non-media URL is shown as it is. */
  src: string;
  /** The original's pixel width, when known: no candidate claims to be wider than the original. */
  intrinsicWidth?: number | null;
  /** The `sizes` attribute; when a PreviewWidthContext width is set, that wins. */
  sizes: string;
  /** `src` for browsers without `srcset`. */
  fallbackWidth?: MediaPreviewWidth;
  /** Both the preview and the original failed. */
  onFail?: () => void;
  /** A GIF gets a still of its first frame: only for a tile that starts the GIF itself once the page has loaded. */
  still?: boolean;
};

const fileName = (url: string): string => {
  const last = new URL(url, "http://x").pathname.split("/").pop() ?? "";
  try { return decodeURIComponent(last).replace(/[\x00-\x1f:<>"/\\|?*]+/g, " ").trim() || "image"; } catch { return "image"; }
};

const IMAGE_MIME: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", avif: "image/avif", gif: "image/gif" };
const imageMime = (path: string): string | null => IMAGE_MIME[/\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? ""] ?? null;

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The drag-out payload names the original, never the preview the tile shows. */
export function dragOriginal(event: DragEvent<HTMLImageElement>, original: string): void {
  const dt = event.dataTransfer;
  if (!dt) return;
  const abs = new URL(original, window.location.origin).href, mime = imageMime(new URL(abs).pathname);
  if (mime) dt.setData("DownloadURL", `${mime}:${fileName(abs)}:${abs}`);
  const link = event.currentTarget.closest("a")?.href;
  const img = `<img src="${escapeHtml(abs)}" alt="${escapeHtml(event.currentTarget.alt)}">`;
  dt.setData("text/html", link ? `<a href="${escapeHtml(link)}">${img}</a>` : img);
}

export function PreviewImg({ src, intrinsicWidth, sizes, fallbackWidth, onFail, still, onDragStart, ref, ...rest }: Props) {
  const scoped = useScopedPath(), tileWidth = useContext(PreviewWidthContext), version = useContext(MediaVersionContext);
  const [originalFor, setOriginalFor] = useState<string | null>(null);
  const set = originalFor === src ? null : mediaPreviewSet(src, intrinsicWidth, fallbackWidth, version, still);
  const original = scoped(src);
  const fail = () => { if (set) setOriginalFor(src); else onFail?.(); };
  return (
    <img
      {...rest}
      ref={(img) => {
        if (img?.complete && !img.naturalWidth) fail();
        if (typeof ref === "function") return ref(img);
        if (ref) ref.current = img;
      }}
      src={set ? scoped(set.src) : original}
      srcSet={set ? set.srcSet.split(", ").map((c) => { const at = c.lastIndexOf(" "); return `${scoped(c.slice(0, at))}${c.slice(at)}`; }).join(", ") : undefined}
      sizes={set ? (tileWidth ? `${Math.ceil(tileWidth)}px` : sizes) : undefined}
      data-original={original}
      data-preview={set ? "" : undefined}
      onError={fail}
      onDragStart={(e) => { dragOriginal(e, original); onDragStart?.(e); }}
    />
  );
}
