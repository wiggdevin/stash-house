"use client";
import { ScopedImg, ScopedVideo } from "@/lib/auth/scoped-tags";
/**
 * A screen drawn read-only at its own size (A1): every node through `nodeCss`, the function the canvas and the export
 * page use, so the player and the flow map show what the PNG shows. No pointer handling here; callers scale it.
 */
import type { FrameNode, NativeNode } from "@stash/schema";
import { memo, type CSSProperties, type ReactNode } from "react";
import { layerMediaCss, layerSrc, NO_FILL_CANVAS, nodeCss } from "../node-css";

export const ScreenView = memo(function ScreenView({
  frame,
  kids,
  radius = 0,
  media = true,
  children,
}: {
  frame: FrameNode;
  kids: readonly NativeNode[];
  radius?: number;
  /** False for tiny thumbnails: images stay, videos show no frames (no autoplay in a list). */
  media?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="relative overflow-hidden" style={{ width: frame.width, height: frame.height, background: frame.background ?? NO_FILL_CANVAS, borderRadius: radius }}>
      {kids.map((n) => {
        const { css } = nodeCss(frame, n);
        return (
          <div key={n.id} data-screen-node={n.id} style={css as CSSProperties}>
            {n.type === "text" ? n.text : null}
            {n.type === "layer" ? (
              n.mediaKind === "video" ? (
                media && n.visible !== false ? <ScopedVideo src={layerSrc(n)} muted loop playsInline autoPlay preload="metadata" style={layerMediaCss(n) as CSSProperties} /> : null
              ) : (
                // eslint-disable-next-line @next/next/no-img-element
                <ScopedImg src={layerSrc(n)} alt="" draggable={false} style={layerMediaCss(n) as CSSProperties} />
              )
            ) : null}
          </div>
        );
      })}
      {children}
    </div>
  );
});
