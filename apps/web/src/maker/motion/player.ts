/**
 * The motion preview player (M1, make-types spec section 4 "Preview with Motion"). One player per page: the panel
 * (inspector slot) drives it and the canvas overlay (canvas world) draws it, so it lives here, outside both.
 *
 * Motion is only the clock: one linear `animate(0, durationS, { autoplay: false })` whose value is the time in seconds.
 * Every tick (`onUpdate`) writes `poseCss(node, t)` straight onto each registered wrapper element, with no React render, so
 * a scrub or a play costs one style write per animated node. Play calls `play()`, a scrub sets `controls.time`, Loop
 * rebuilds the clock with `repeat: Infinity`. The clock always runs the frame's whole `durationS`.
 * Reduced motion: Play does nothing; the pose follows the scrub only. Scrubbing never writes to the doc.
 */
import { animate, type AnimationPlaybackControls } from "motion";
import type { NativeNode } from "@stash/schema";
import { useSyncExternalStore } from "react";
import { poseCss } from "../node-css";

export type PlayerView = {
  canvasId: string;
  frameId: string;
  durationS: number;
  playing: boolean;
  loop: boolean;
};

type Bound = { el: HTMLElement; node: Pick<NativeNode, "anim"> };

const reducedQuery = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Write one pose onto a wrapper element (the same four declarations the export page writes inline). */
export function applyPose(el: HTMLElement, node: Pick<NativeNode, "anim">, t: number): void {
  const css = poseCss(node, t) as Record<"translate" | "scale" | "rotate" | "opacity", string>;
  el.style.translate = css.translate;
  el.style.scale = css.scale;
  el.style.rotate = css.rotate;
  el.style.opacity = css.opacity;
}

export class MotionPlayer {
  /** The full-screen intro listens for natural completion, never a pause or scrub. */
  onEnded?: () => void;
  private view: PlayerView | null = null;
  private t = 0;
  private controls: AnimationPlaybackControls | null = null;
  private readonly bound = new Map<string, Bound>();
  private readonly viewListeners = new Set<() => void>();
  private readonly timeListeners = new Set<(t: number) => void>();
  /** Tests and the gate pass their own clock factory; the app uses motion's `animate`. */
  constructor(
    private readonly clock: typeof animate = animate,
    private readonly reduced: () => boolean = reducedQuery,
  ) {}

  get state(): PlayerView | null {
    return this.view;
  }
  /** The clock's time (s); the last pose the player drew. */
  get time(): number {
    return this.t;
  }
  /** The Motion controls (the M1 gate sets `controls.time` on them). */
  get clockControls(): AnimationPlaybackControls | null {
    return this.controls;
  }
  get reducedMotion(): boolean {
    return this.reduced();
  }

  subscribe = (fn: () => void): (() => void) => {
    this.viewListeners.add(fn);
    return () => this.viewListeners.delete(fn);
  };
  getView = (): PlayerView | null => this.view;
  /** Called on every tick with the time; for the scrub and the readout, which write their DOM directly. */
  onTime(fn: (t: number) => void): () => void {
    this.timeListeners.add(fn);
    return () => this.timeListeners.delete(fn);
  }

  private set(next: PlayerView | null) {
    this.view = next;
    this.viewListeners.forEach((fn) => fn());
  }

  private draw(t: number) {
    this.t = t;
    for (const b of this.bound.values()) applyPose(b.el, b.node, t);
    this.timeListeners.forEach((fn) => fn(t));
  }

  private build(durationS: number, loop: boolean, at: number) {
    this.controls?.stop();
    const controls = this.clock(0, durationS, {
      duration: durationS,
      ease: "linear",
      autoplay: false,
      repeat: loop ? Infinity : 0,
      onUpdate: (v: number) => this.draw(v),
      onComplete: () => {
        if (this.view && !this.view.loop && this.controls === controls) {
          const playing = this.view.playing;
          this.draw(this.view.durationS);
          this.set({ ...this.view, playing: false });
          if (playing) this.onEnded?.();
        }
      },
    });
    this.controls = controls;
    controls.time = Math.min(Math.max(0, at), durationS);
    this.draw(Math.min(Math.max(0, at), durationS));
  }

  /** Show the player over a frame (or move it to another frame), paused at `at`. */
  open(canvasId: string, frameId: string, durationS: number, at = this.view?.frameId === frameId ? this.t : 0): void {
    const loop = this.view?.loop ?? false;
    this.build(durationS, loop, at);
    this.set({ canvasId, frameId, durationS, playing: false, loop });
  }

  /** The frame's length changed: keep the time inside it and keep playing if it was. */
  setDuration(durationS: number): void {
    const v = this.view;
    if (!v || v.durationS === durationS) return;
    const playing = v.playing;
    this.build(durationS, v.loop, Math.min(this.t, durationS));
    this.set({ ...v, durationS, playing: false });
    if (playing) this.play();
  }

  play(): void {
    const v = this.view;
    if (!v || !this.controls || this.reduced()) return;
    if (this.t >= v.durationS - 1e-3) this.controls.time = 0;
    this.controls.play();
    this.set({ ...v, playing: true });
  }

  pause(): void {
    const v = this.view;
    if (!v) return;
    this.controls?.pause();
    if (v.playing) this.set({ ...v, playing: false });
  }

  toggle(): void {
    if (this.view?.playing) this.pause();
    else this.play();
  }

  /** A scrub: pause, then set the clock's time; the next tick draws it. The pose is drawn now as well, so a scrub
   * shows at once even on a frame the clock skips. */
  seek(t: number): void {
    const v = this.view;
    if (!v || !this.controls) return;
    const at = Math.min(Math.max(0, t), v.durationS);
    this.pause();
    this.controls.time = at;
    this.draw(at);
  }

  setLoop(loop: boolean): void {
    const v = this.view;
    if (!v || v.loop === loop) return;
    const playing = v.playing;
    this.build(v.durationS, loop, this.t);
    this.set({ ...v, loop, playing: false });
    if (playing) this.play();
  }

  /** Stop: the player leaves the canvas and the editable nodes show again. */
  close(): void {
    this.controls?.stop();
    this.controls = null;
    this.t = 0;
    this.set(null);
  }

  /** The overlay registers each posed wrapper; null unregisters. A new element is drawn at the current time at once. */
  bind(nodeId: string, el: HTMLElement | null, node?: Pick<NativeNode, "anim">): void {
    if (!el || !node) {
      this.bound.delete(nodeId);
      return;
    }
    this.bound.set(nodeId, { el, node });
    applyPose(el, node, this.t);
  }
}

const KEY = Symbol.for("stash.motion-player");
type G = typeof globalThis & { [KEY]?: MotionPlayer };

/** The page's player (one per page; module copies share it through globalThis). */
export function motionPlayer(): MotionPlayer {
  const g = globalThis as G;
  const p = (g[KEY] ??= new MotionPlayer());
  // Dev and test builds expose it for the M1 gate (`controls.time` set from a real browser); production does not.
  if (process.env.NODE_ENV !== "production" && typeof window !== "undefined") (window as unknown as { __stashMotion?: MotionPlayer }).__stashMotion = p;
  return p;
}

export function usePlayerView(player: MotionPlayer = motionPlayer()): PlayerView | null {
  return useSyncExternalStore(player.subscribe, player.getView, () => null);
}
