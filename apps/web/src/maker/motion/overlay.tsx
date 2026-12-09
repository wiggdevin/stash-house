"use client";
import { ScopedImg, ScopedVideo } from "@/lib/auth/scoped-tags";
/**
 * The motion player on the canvas (M1, one entry in MAKER_OVERLAYS). While the panel plays or scrubs, it sits exactly
 * over the motion frame in world space and draws every node through `posedNodeCss`, the function the export page uses:
 * a wrapper per node carries the pose (pivoting on the node's centre), the inner node keeps its own angle and opacity.
 * The player clock writes the wrappers' pose on every tick (player.ts); React renders only when the nodes change.
 * It takes no pointer events, so the frame and its nodes under it stay selectable; Stop removes it.
 */
import type { FrameNode, NativeNode } from "@stash/schema";
import { memo, useEffect, type CSSProperties } from "react";
import { layerMediaCss, layerSrc, NO_FILL_CANVAS, posedNodeCss } from "../node-css";
import type { MakerOverlay } from "../types";
import { motionPlayer, usePlayerView, type MotionPlayer } from "./player";
import { MOTION_DEFAULTS } from "@stash/schema";

/** One node drawn through `posedNodeCss`: a wrapper the player poses, the inner node with its own angle and opacity. */
export const PosedNode = memo(function PosedNode({ frame, node, player, mini = false }: { frame: FrameNode; node: NativeNode; player: MotionPlayer; mini?: boolean }) {
  // Drawn at rest here; the player writes the pose onto the wrapper (bind draws the current time at once).
  const { wrapper, inner } = posedNodeCss(frame, node, 0);
  const { translate: _t, scale: _s, rotate: _r, opacity: _o, ...box } = wrapper;
  return (
    // A mini preview (preset audition) carries no ids: the canvas player's wrappers stay the only `data-pose` nodes.
    <div data-pose={mini ? undefined : node.id} data-testid={mini ? undefined : `motion-pose-${node.id}`} ref={(el) => player.bind(node.id, el, node)} style={box as CSSProperties}>
      <div data-testid={mini ? undefined : `motion-inner-${node.id}`} style={inner as CSSProperties}>
        {node.type === "text" ? node.text : null}
        {node.type === "layer" ? (
          node.mediaKind === "video" ? (
            <ScopedVideo src={layerSrc(node)} muted playsInline preload="metadata" style={layerMediaCss(node) as CSSProperties} />
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <ScopedImg src={layerSrc(node)} alt="" draggable={false} style={layerMediaCss(node) as CSSProperties} />
          )
        ) : null}
      </div>
    </div>
  );
});

function Player({ frame, kids, zoom, player }: { frame: FrameNode; kids: readonly NativeNode[]; zoom: number; player: MotionPlayer }) {
  // A changed frame length (TimingControls or a peer) moves the clock's end with it.
  const durationS = frame.durationS ?? MOTION_DEFAULTS.durationS;
  useEffect(() => player.setDuration(durationS), [player, durationS]);
  return (
    <div
      data-testid="motion-player"
      data-frame={frame.id}
      aria-hidden
      className="pointer-events-none absolute overflow-hidden"
      style={{
        left: frame.left - frame.width / 2,
        top: frame.top - frame.height / 2,
        width: frame.width,
        height: frame.height,
        // The same fill the canvas frame draws, so opening and closing the player does not flash.
        background: frame.background ?? NO_FILL_CANVAS,
        boxShadow: `0 0 0 ${2 / Math.max(zoom, 0.01)}px rgb(var(--brand))`,
      }}
    >
      {kids.map((n) => (
        <PosedNode key={n.id} frame={frame} node={n} player={player} />
      ))}
    </div>
  );
}

export const Overlay: MakerOverlay | null = function MotionOverlay({ canvasId, frames, childrenOf, zoom }) {
  const player = motionPlayer();
  const view = usePlayerView(player);
  const frame = view && view.canvasId === canvasId ? frames.find((f) => f.id === view.frameId && f.makeType === "motion") : undefined;
  // The frame was deleted or changed type: the player goes with it.
  useEffect(() => {
    if (view && view.canvasId === canvasId && !frame) player.close();
  }, [view, frame, canvasId, player]);
  if (!frame) return null;
  return <Player frame={frame} kids={childrenOf.get(frame.id) ?? []} zoom={zoom} player={player} />;
};
