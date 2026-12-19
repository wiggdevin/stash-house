"use client";
import type { FrameNode, NativeNode } from "@stash/schema";
import { memo, type CSSProperties } from "react";
import { ScopedImg, ScopedVideo } from "@/lib/auth/scoped-tags";
import { layerMediaCss, layerSrc, NO_FILL_CANVAS, nodeCss } from "../node-css";

export const ShotPicture = memo(function ShotPicture({ frame, kids, width, height, className, style, testId }: {
  frame: FrameNode; kids: readonly NativeNode[]; width: number; height: number; className?: string; style?: CSSProperties; testId?: string;
}) {
  const k = Math.min(width / frame.width, height / frame.height);
  return (
    <div aria-hidden data-testid={testId} className={className} style={{ position: "relative", width, height, overflow: "hidden", background: "rgb(var(--gray-900))", ...style }}>
      <div style={{ position: "absolute", left: (width - frame.width * k) / 2, top: (height - frame.height * k) / 2, width: frame.width, height: frame.height, transform: `scale(${k})`, transformOrigin: "0 0", background: frame.background ?? NO_FILL_CANVAS, overflow: "hidden" }}>
        {kids.map((n) => n.visible === false ? null : (
          <div key={n.id} style={nodeCss(frame, n).css as CSSProperties}>
            {n.type === "text" ? n.text : n.type === "layer" ? (
              n.mediaKind === "video"
                ? <ScopedVideo src={`${layerSrc(n)}#t=0.1`} muted playsInline preload="metadata" style={layerMediaCss(n) as CSSProperties} />
                : <ScopedImg src={layerSrc(n)} alt="" draggable={false} style={layerMediaCss(n) as CSSProperties} />
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
});
