import { animate, type AnimationPlaybackControls } from "motion";
import type { NativeNode } from "@stash/schema";
import { useSyncExternalStore } from "react";
import { poseCss } from "../node-css";

export type PlayerView = { canvasId: string; frameId: string; durationS: number; playing: boolean; loop: boolean };
const reducedQuery = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const applyPose = (el: HTMLElement, node: Pick<NativeNode, "anim">, t: number) => Object.assign(el.style, poseCss(node, t));

export class MotionPlayer {
  onEnded?: () => void;
  private view: PlayerView | null = null;
  private t = 0;
  private controls: AnimationPlaybackControls | null = null;
  private readonly bound = new Map<string, { el: HTMLElement; node: Pick<NativeNode, "anim"> }>();
  private readonly viewListeners = new Set<() => void>();
  private readonly timeListeners = new Set<(t: number) => void>();

  constructor(private readonly clock: typeof animate = animate, private readonly reduced: () => boolean = reducedQuery) {}
  get state(): PlayerView | null { return this.view; }
  get time(): number { return this.t; }
  get clockControls(): AnimationPlaybackControls | null { return this.controls; }
  get reducedMotion(): boolean { return this.reduced(); }
  subscribe = (fn: () => void): (() => void) => { this.viewListeners.add(fn); return () => this.viewListeners.delete(fn); };
  getView = (): PlayerView | null => this.view;
  onTime(fn: (t: number) => void): () => void { this.timeListeners.add(fn); return () => this.timeListeners.delete(fn); }
  private set(next: PlayerView | null) { this.view = next; this.viewListeners.forEach((fn) => fn()); }
  private draw(t: number) { this.t = t; this.bound.forEach((b) => applyPose(b.el, b.node, t)); this.timeListeners.forEach((fn) => fn(t)); }

  private build(durationS: number, loop: boolean, at: number) {
    this.controls?.stop();
    const controls = this.clock(0, durationS, {
      duration: durationS, ease: "linear", autoplay: false, repeat: loop ? Infinity : 0,
      onUpdate: (v: number) => this.draw(v),
      onComplete: () => {
        if (!this.view || this.view.loop || this.controls !== controls) return;
        const playing = this.view.playing;
        this.draw(this.view.durationS);
        this.set({ ...this.view, playing: false });
        if (playing) this.onEnded?.();
      },
    });
    this.controls = controls;
    const clamped = Math.min(Math.max(0, at), durationS);
    controls.time = clamped; this.draw(clamped);
  }
  private rebuild(patch: Partial<Pick<PlayerView, "durationS" | "loop">>) {
    const v = this.view;
    if (!v) return;
    const next = { ...v, ...patch };
    if (next.durationS === v.durationS && next.loop === v.loop) return;
    this.build(next.durationS, next.loop, Math.min(this.t, next.durationS));
    this.set({ ...next, playing: false });
    if (v.playing) this.play();
  }

  open(canvasId: string, frameId: string, durationS: number, at = this.view?.frameId === frameId ? this.t : 0): void {
    const loop = this.view?.loop ?? false;
    this.build(durationS, loop, at);
    this.set({ canvasId, frameId, durationS, playing: false, loop });
  }
  setDuration(durationS: number): void { this.rebuild({ durationS }); }
  setLoop(loop: boolean): void { this.rebuild({ loop }); }
  play(): void {
    const v = this.view;
    if (!v || !this.controls || this.reduced()) return;
    if (this.t >= v.durationS - 1e-3) this.controls.time = 0;
    this.controls.play(); this.set({ ...v, playing: true });
  }
  pause(): void { if (this.view) { this.controls?.pause(); if (this.view.playing) this.set({ ...this.view, playing: false }); } }
  toggle(): void { this.view?.playing ? this.pause() : this.play(); }
  seek(t: number): void {
    if (!this.view || !this.controls) return;
    const at = Math.min(Math.max(0, t), this.view.durationS);
    this.pause(); this.controls.time = at; this.draw(at);
  }
  close(): void { this.controls?.stop(); this.controls = null; this.t = 0; this.set(null); }
  bind(nodeId: string, el: HTMLElement | null, node?: Pick<NativeNode, "anim">): void {
    if (!el || !node) return void this.bound.delete(nodeId);
    this.bound.set(nodeId, { el, node }); applyPose(el, node, this.t);
  }
}

const KEY = Symbol.for("stash.motion-player");
export function motionPlayer(): MotionPlayer {
  const p = ((globalThis as typeof globalThis & { [KEY]?: MotionPlayer })[KEY] ??= new MotionPlayer());
  if (process.env.NODE_ENV !== "production" && typeof window !== "undefined") (window as unknown as { __stashMotion?: MotionPlayer }).__stashMotion = p;
  return p;
}
export const usePlayerView = (player: MotionPlayer = motionPlayer()): PlayerView | null => useSyncExternalStore(player.subscribe, player.getView, () => null);
