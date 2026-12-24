"use client";
import { MOTION_DEFAULTS, type FrameNode, type NativeNode } from "@stash/schema";
import { memo, useEffect, type CSSProperties } from "react";
import { ScopedImg, ScopedVideo } from "@/lib/auth/scoped-tags";
import { layerMediaCss, layerSrc, NO_FILL_CANVAS, posedNodeCss } from "../node-css";
import type { MakerOverlay } from "../types";
import { motionPlayer, usePlayerView, type MotionPlayer } from "./player";

export const PosedNode = memo(function PosedNode({ frame, node, player, mini = false }: { frame: FrameNode; node: NativeNode; player: MotionPlayer; mini?: boolean }) {
  const { wrapper: { translate: _t, scale: _s, rotate: _r, opacity: _o, ...box }, inner } = posedNodeCss(frame, node, 0);
  return (
    <div data-pose={mini ? undefined : node.id} data-testid={mini ? undefined : `motion-pose-${node.id}`} ref={(el) => player.bind(node.id, el, node)} style={box as CSSProperties}>
      <div data-testid={mini ? undefined : `motion-inner-${node.id}`} style={inner as CSSProperties}>
        {node.type === "text" && node.text}
        {node.type === "layer" && (node.mediaKind === "video"
          ? <ScopedVideo src={layerSrc(node)} muted playsInline preload="metadata" style={layerMediaCss(node) as CSSProperties} />
          // eslint-disable-next-line @next/next/no-img-element
          : <ScopedImg src={layerSrc(node)} alt="" draggable={false} style={layerMediaCss(node) as CSSProperties} />)}
      </div>
    </div>
  );
});

function Player({ frame, kids, zoom, player }: { frame: FrameNode; kids: readonly NativeNode[]; zoom: number; player: MotionPlayer }) {
  const durationS = frame.durationS ?? MOTION_DEFAULTS.durationS;
  useEffect(() => player.setDuration(durationS), [player, durationS]);
  return (
    // An outline snaps to whole pixels before the canvas zoom scales it. The ring keeps its fractional width.
    <div
      data-testid="motion-player" data-frame={frame.id} aria-hidden
      className="pointer-events-none absolute overflow-hidden ring-(length:--motion-ring) ring-brand"
      style={{
        left: frame.left - frame.width / 2, top: frame.top - frame.height / 2, width: frame.width, height: frame.height,
        background: frame.background ?? NO_FILL_CANVAS, "--motion-ring": `${2 / Math.max(zoom, 0.01)}px`,
      } as CSSProperties}
    >
      {kids.map((n) => <PosedNode key={n.id} frame={frame} node={n} player={player} />)}
    </div>
  );
}

export const Overlay: MakerOverlay | null = function MotionOverlay({ canvasId, frames, childrenOf, zoom }) {
  const player = motionPlayer();
  const view = usePlayerView(player);
  const frame = view?.canvasId === canvasId ? frames.find((f) => f.id === view.frameId && f.makeType === "motion") : undefined;
  useEffect(() => { if (view?.canvasId === canvasId && !frame) player.close(); }, [view, frame, canvasId, player]);
  return frame ? <Player frame={frame} kids={childrenOf.get(frame.id) ?? []} zoom={zoom} player={player} /> : null;
};
