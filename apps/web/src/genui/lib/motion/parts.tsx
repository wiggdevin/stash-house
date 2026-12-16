"use client";
/**
 * The motion parts (make-types spec section 4, "Generated panels"): MotionAudition (presets as small looping previews),
 * TimingControls (duration, fps) and StepList (a timing row per step). The motion maker panel and a pinned
 * MotionAudition both draw them; each write is one intent through the host. Values: DESIGN.md "Maker layer patterns"
 * (panel #151515, fields white/6%, 11px labels, off-white primary), 44px targets at ≤640px.
 */
import { EASES, MOTION_DEFAULTS, MOTION_LIMITS, MOTION_PRESET_LABEL, MOTION_PRESETS, presetSteps, type AnimStep, type EaseName, type FrameNode, type MotionPreset, type NativeNode } from "@stash/schema";
import { Check, ChevronDown, X } from "lucide-react";
import { layerLabel } from "@/maker-canvas/layer-label";
import { useReducedMotion } from "motion/react";
import { useContext, useEffect, useMemo, useState } from "react";
import { focusRing } from "@/maker/clip/ui";
import { NumberField, Segmented } from "./fields";
import { NO_FILL_CANVAS } from "@/maker/node-css";
import { PosedNode } from "@/maker/motion/overlay";
import { MotionPlayer } from "@/maker/motion/player";
import { cn } from "@/lib/cn";
import { MotionContext } from "./host";

/** The three presets shown as tiles; the other two sit under "More presets". */
export const AUDITION_PRESETS: readonly MotionPreset[] = ["fade-up", "slide-in-left", "scale-pop"];
const MORE_PRESETS = MOTION_PRESETS.filter((p) => !AUDITION_PRESETS.includes(p));
const EASE_LABEL: Record<EaseName, string> = { linear: "Linear", easeIn: "Ease in", easeOut: "Ease out", easeInOut: "Ease in-out", backOut: "Back out", easeOutExpo: "Fast ease-out", popOut: "Pop out" };
const PROP_LABEL: Record<AnimStep["prop"], string> = { x: "Horizontal movement", y: "Vertical movement", scale: "Scale", rotate: "Rotate", opacity: "Opacity" };
const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** How long a preset plays over `count` targets (with its stagger), plus a 0.6 s hold so the loop reads. */
export function auditionLength(preset: MotionPreset, count: number): number {
  const steps = Array.from({ length: Math.max(1, count) }, (_, index) => presetSteps(preset, { index })).flat();
  return round3(Math.max(...steps.map((s) => s.t + s.dur)) + 0.6);
}

/**
 * A small copy of the frame playing one preset on the target nodes, looping on its own clock (the same MotionPlayer and
 * `poseCss` as the canvas player). Reduced motion: no loop; the pose part way into the entrance shows its direction.
 */
function MiniPreview({ frame, kids, targets, preset, width }: { frame: FrameNode; kids: readonly NativeNode[]; targets: readonly NativeNode[]; preset: MotionPreset; width: number }) {
  const reduced = !!useReducedMotion();
  const player = useMemo(() => new MotionPlayer(), []);
  const order = useMemo(() => new Map(targets.map((n, i) => [n.id, i])), [targets]);
  const posed = useMemo(() => kids.map((n) => (order.has(n.id) ? { ...n, anim: presetSteps(preset, { index: order.get(n.id)! }) } : { ...n, anim: undefined })), [kids, order, preset]);
  const length = auditionLength(preset, targets.length);
  useEffect(() => {
    player.open("audition", frame.id, length, reduced ? 0.18 : 0);
    if (!reduced) {
      player.setLoop(true);
      player.play();
    }
    return () => player.close();
  }, [player, frame.id, length, reduced]);
  const s = width / frame.width;
  const local = { ...frame, left: frame.width / 2, top: frame.height / 2 };
  const shift = (n: NativeNode) => ({ ...n, left: n.left - frame.left + frame.width / 2, top: n.top - frame.top + frame.height / 2 });
  return (
    <div aria-hidden className="relative overflow-hidden rounded-[8px] ring-1 ring-white/20" style={{ width, height: frame.height * s, background: frame.background ?? NO_FILL_CANVAS }}>
      <div className="pointer-events-none absolute top-0 left-0 origin-top-left" style={{ width: frame.width, height: frame.height, transform: `scale(${s})` }}>
        {posed.map((n) => (
          <PosedNode key={n.id} frame={local} node={shift(n) as NativeNode} player={player} mini />
        ))}
      </div>
    </div>
  );
}

/** Presets as looping previews: one click applies it to the target nodes (one intent, one undo step). */
export function MotionAudition({ tileWidth = 92 }: { tileWidth?: number }) {
  const host = useContext(MotionContext);
  const [more, setMore] = useState(false);
  if (!host) return null;
  const { frame, kids, targets, chosen } = host;
  const none = targets.length === 0;
  const apply = (preset: MotionPreset) => host.act("motion.applyPreset", { preset, nodeIds: targets.map((n) => n.id) });
  if (host.readOnly) {
    // In a chat turn the previews play but apply nothing (3z BLOCK 4); pinning is how a preset is applied.
    return (
      <div className="flex flex-col gap-2" data-testid="motion-audition" data-readonly="">
        <div className="grid grid-cols-3 gap-2">
          {AUDITION_PRESETS.map((p) => (
            <figure key={p} data-testid={`motion-preset-${p}`} className="flex min-w-0 flex-col items-center gap-1.5 p-1.5 text-[11px] leading-4 text-gray-300">
              <MiniPreview frame={frame} kids={kids} targets={targets} preset={p} width={tileWidth} />
              <figcaption>{MOTION_PRESET_LABEL[p]}</figcaption>
            </figure>
          ))}
        </div>
        <p className="text-[11px] leading-4 text-gray-400" data-testid="motion-audition-target">
          {none ? "Add a layer to this frame to animate it." : `Previews on ${frame.name}. Pin to canvas to apply a preset.`}
        </p>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2" data-testid="motion-audition">
      <p className="text-[11px] leading-4 text-gray-400" data-testid="motion-audition-target">
        {none ? "Add a layer to this frame to animate it." : `Choose a preset to apply it to ${targets.length === 1 ? layerLabel(targets[0]!.name) || "1 layer" : `${targets.length} layers`}.`}
      </p>
      <div className="grid grid-cols-3 gap-2">
        {AUDITION_PRESETS.map((p) => (
          <button
            key={p}
            type="button"
            disabled={none}
            aria-pressed={chosen === p}
            data-testid={`motion-preset-${p}`}
            onClick={() => apply(p)}
            className={cn(
              "group flex min-w-0 flex-col items-center gap-1.5 rounded-[12px] p-1.5 text-[11px] leading-4 text-gray-300 transition-colors duration-150 hover:bg-white/[0.06] disabled:opacity-40 max-sm:min-h-11",
              chosen === p && "bg-white/[0.08] text-white ring-1 ring-white/25",
              focusRing,
            )}
          >
            <MiniPreview frame={frame} kids={kids} targets={targets} preset={p} width={tileWidth} />
            {MOTION_PRESET_LABEL[p]}
            {chosen === p ? (
              <span data-testid="motion-preset-applied" className="inline-flex items-center gap-0.5 text-[10px] font-medium text-emerald-300">
                <Check className="size-3" aria-hidden /> Applied
              </span>
            ) : null}
          </button>
        ))}
      </div>
      <button
        type="button"
        aria-expanded={more}
        data-testid="motion-more-presets"
        onClick={() => setMore((m) => !m)}
        className={cn("flex h-7 w-fit items-center gap-1 rounded-full px-2 text-xs text-gray-400 hover:bg-white/10 hover:text-white max-sm:h-11", focusRing)}
      >
        More presets <ChevronDown className={cn("size-3.5 transition-transform duration-150", more && "rotate-180")} aria-hidden />
      </button>
      {more ? (
        <div className="flex flex-wrap gap-1.5">
          {MORE_PRESETS.map((p) => (
            <button
              key={p}
              type="button"
              disabled={none}
              aria-pressed={chosen === p}
              data-testid={`motion-preset-${p}`}
              onClick={() => apply(p)}
              className={cn("h-8 rounded-full px-3 text-xs text-gray-200 ring-1 ring-white/15 hover:bg-white/10 disabled:opacity-40 max-sm:h-11", chosen === p && "bg-white/85 text-[#0e0e0e] ring-0", focusRing)}
            >
              {MOTION_PRESET_LABEL[p]}
              {chosen === p ? " · Applied" : ""}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The frame's length and frame rate. */
export function TimingControls() {
  const host = useContext(MotionContext);
  if (!host) return null;
  const d = host.frame.durationS ?? MOTION_DEFAULTS.durationS;
  const fps = host.frame.fps ?? MOTION_DEFAULTS.fps;
  return (
    <div className="flex items-end gap-3" data-testid="motion-timing">
      <NumberField label="Length" unit="s" value={d} step={0.5} min={MOTION_LIMITS.minDurationS} max={MOTION_LIMITS.maxDurationS} testId="motion-duration" onCommit={(v) => host.act("motion.setTiming", { durationS: v })} />
      <div className="flex flex-col gap-1 text-xs text-gray-400">
        <span>Frame rate</span>
        <div className="flex h-8 items-center">
          <Segmented<24 | 30> label="Frame rate" value={fps} options={[{ value: 24, label: "24" }, { value: 30, label: "30" }]} testId="motion-fps" onChange={(v) => host.act("motion.setTiming", { fps: v })} />
        </div>
      </div>
    </div>
  );
}

/** The step's span on the frame's timeline: a bar from `t` to `t + dur` over the frame's length. */
function SpanBar({ step, durationS }: { step: AnimStep; durationS: number }) {
  const left = Math.min(100, (step.t / durationS) * 100);
  const width = Math.max(1.5, Math.min(100 - left, (step.dur / durationS) * 100));
  return (
    <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-white/[0.06]" aria-hidden>
      <span className="absolute inset-y-0 rounded-full bg-[rgb(var(--brand))]" style={{ left: `${left}%`, width: `${width}%` }} />
    </div>
  );
}

const valueText = (s: AnimStep) => {
  const f = (v: number) => (s.prop === "opacity" || s.prop === "scale" ? `${Math.round(v * 100)}%` : s.prop === "rotate" ? `${round3(v)}°` : `${round3(v)}px`);
  return `${f(s.from)} → ${f(s.to)}`;
};

/** Where a preset's own steps begin: 0, or 0.4 s for hold-then-cut, whose hold is part of the preset. */
const presetStart = (p: MotionPreset) => Math.min(...presetSteps(p).map((s) => s.t));

/** The preset a node's steps came from, when they match one (shifted by a start of 0 or more). */
function presetOf(steps: readonly AnimStep[]): MotionPreset | null {
  const t0 = Math.min(...steps.map((s) => s.t));
  const norm = (xs: readonly AnimStep[], from: number) => JSON.stringify(xs.map((s) => ({ ...s, t: round3(s.t - from) })).sort((a, b) => a.prop.localeCompare(b.prop)));
  const mine = norm(steps, t0);
  return MOTION_PRESETS.find((p) => round3(t0 - presetStart(p)) >= 0 && norm(presetSteps(p), presetStart(p)) === mine) ?? null;
}

/** One animated node: its name, a preset swap, Clear, and a timing row per step (start, length, ease, span). */
function NodeSteps({ node, durationS }: { node: NativeNode & { anim: AnimStep[] }; durationS: number }) {
  const host = useContext(MotionContext)!;
  const steps = node.anim;
  const write = (next: AnimStep[]) => host.act("motion.setSteps", { nodeId: node.id, steps: next });
  const patch = (i: number, p: Partial<AnimStep>) => write(steps.map((s, j) => (j === i ? { ...s, ...p } : s)));
  const current = presetOf(steps);
  const swap = (preset: MotionPreset) => {
    // Keep the node's start: a swapped preset begins where the old steps began, less the old preset's own hold.
    const t0 = round3(Math.max(0, Math.min(...steps.map((s) => s.t)) - (current ? presetStart(current) : 0)));
    write(presetSteps(preset).map((s) => ({ ...s, t: round3(s.t + t0) })));
  };
  return (
    <li className="flex flex-col gap-2 rounded-[12px] bg-white/[0.03] p-2.5" data-testid={`motion-steps-${node.id}`}>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm text-white">{node.name || (node.type === "text" ? "Text" : "Layer")}</span>
        <label className="relative flex items-center">
          <span className="sr-only">Preset for {node.name || "this layer"}</span>
          <select
            value={current ?? ""}
            data-testid={`motion-swap-${node.id}`}
            onChange={(e) => e.target.value && swap(e.target.value as MotionPreset)}
            className={cn("h-7 appearance-none rounded-full bg-white/[0.06] py-0 pr-7 pl-3 text-xs text-gray-200 max-sm:h-11", focusRing)}
          >
            {current ? null : <option value="">Custom</option>}
            {MOTION_PRESETS.map((p) => (
              <option key={p} value={p}>
                {MOTION_PRESET_LABEL[p]}
              </option>
            ))}
          </select>
          <ChevronDown className="pointer-events-none absolute right-2 size-3.5 text-gray-400" aria-hidden />
        </label>
        <button
          type="button"
          data-testid={`motion-clear-${node.id}`}
          aria-label={`Clear the animation on ${node.name || "this layer"}`}
          title="Clear"
          onClick={() => host.act("motion.clearNode", { nodeId: node.id })}
          className={cn("grid size-7 place-items-center rounded-full text-gray-400 hover:bg-white/10 hover:text-white max-sm:size-11", focusRing)}
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </div>
      <ol className="flex flex-col gap-2">
        {steps.map((s, i) => (
          <li key={i} className="flex flex-col gap-1.5" data-testid={`motion-step-${node.id}-${i}`}>
            <div className="flex items-baseline justify-between text-[11px] leading-4">
              <span className="text-gray-300">{PROP_LABEL[s.prop]}</span>
              <span className="text-gray-500 tabular-nums">{valueText(s)}</span>
            </div>
            <SpanBar step={s} durationS={durationS} />
            <div className="flex items-end gap-2">
              <NumberField label="Start" unit="s" value={s.t} step={0.05} min={0} max={MOTION_LIMITS.maxDurationS} testId={`motion-step-${node.id}-${i}-t`} onCommit={(v) => patch(i, { t: round3(Math.max(0, v)) })} />
              <NumberField label="Length" unit="s" value={s.dur} step={0.05} min={0.05} max={MOTION_LIMITS.maxDurationS} testId={`motion-step-${node.id}-${i}-dur`} onCommit={(v) => patch(i, { dur: round3(Math.max(0.05, v)) })} />
              <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-gray-400">
                <span>Ease</span>
                <select
                  value={s.ease}
                  aria-label="Ease"
                  data-testid={`motion-step-${node.id}-${i}-ease`}
                  onChange={(e) => patch(i, { ease: e.target.value as EaseName })}
                  className={cn("h-8 w-full min-w-0 rounded-[10px] bg-white/[0.06] px-2 text-sm text-white max-sm:h-11", focusRing)}
                >
                  {(Object.keys(EASES) as EaseName[]).map((e) => (
                    <option key={e} value={e}>
                      {EASE_LABEL[e]}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </li>
        ))}
      </ol>
    </li>
  );
}

/** Every animated node of the frame with its timing rows; a change writes the node's steps at once. */
export function StepList() {
  const host = useContext(MotionContext);
  if (!host) return null;
  const durationS = host.frame.durationS ?? MOTION_DEFAULTS.durationS;
  const animated = host.kids.filter((n): n is NativeNode & { anim: AnimStep[] } => !!n.anim?.length);
  if (!animated.length) return <p className="text-xs text-gray-500" data-testid="motion-steps-empty">Nothing moves yet. Pick a preset above.</p>;
  return (
    <ul className="flex flex-col gap-2" data-testid="motion-steps">
      {animated.map((n) => (
        <NodeSteps key={n.id} node={n} durationS={durationS} />
      ))}
    </ul>
  );
}
