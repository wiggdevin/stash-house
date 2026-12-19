"use client";
import type { FrameNode, NativeNode } from "@stash/schema";
import { memo, type CSSProperties, type ReactNode } from "react";
import { ScopedImg, ScopedVideo } from "@/lib/auth/scoped-tags";
import { layerMediaCss, layerSrc, NO_FILL_CANVAS, nodeCss } from "../node-css";

export const ScreenView = memo(function ScreenView({
  frame, kids, radius = 0, media = true, children,
}: { frame: FrameNode; kids: readonly NativeNode[]; radius?: number; media?: boolean; children?: ReactNode }) {
  return (
    <div className="relative overflow-hidden" style={{ width: frame.width, height: frame.height, background: frame.background ?? NO_FILL_CANVAS, borderRadius: radius }}>
      {kids.map((n) => (
        <div key={n.id} data-screen-node={n.id} style={nodeCss(frame, n).css as CSSProperties}>
          {n.type === "text" ? n.text : n.type === "layer" ? (
            n.mediaKind === "video"
              ? (media && n.visible !== false ? <ScopedVideo src={layerSrc(n)} muted loop playsInline autoPlay preload="metadata" style={layerMediaCss(n) as CSSProperties} /> : null)
              : <ScopedImg src={layerSrc(n)} alt="" draggable={false} style={layerMediaCss(n) as CSSProperties} />
          ) : null}
        </div>
      ))}
      {children}
    </div>
  );
});
