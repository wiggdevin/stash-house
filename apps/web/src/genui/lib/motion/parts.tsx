"use client";
import { EASES, MOTION_DEFAULTS, MOTION_LIMITS, MOTION_PRESET_LABEL, MOTION_PRESETS, presetSteps, type AnimStep, type EaseName, type FrameNode, type MotionPreset, type NativeNode } from "@stash/schema";
import { Check, ChevronDown, X } from "lucide-react";
import { useReducedMotion } from "motion/react";
import { useContext, useEffect, useMemo, useState } from "react";
import { cn } from "@/lib/cn";
import { layerLabel } from "@/maker-canvas/layer-label";
import { focusRing, Segmented } from "@/maker/clip/ui";
import { NO_FILL_CANVAS } from "@/maker/node-css";
import { PosedNode } from "@/maker/motion/overlay";
import { MotionPlayer } from "@/maker/motion/player";
import { MotionContext } from "./host";

export const AUDITION_PRESETS: readonly MotionPreset[] = ["fade-up", "slide-in-left", "scale-pop"];
const MORE_PRESETS = MOTION_PRESETS.filter((p) => !AUDITION_PRESETS.includes(p));
const EASE_LABEL: Record<EaseName, string> = { linear: "Linear", easeIn: "Ease in", easeOut: "Ease out", easeInOut: "Ease in-out", backOut: "Back out", easeOutExpo: "Fast ease-out", popOut: "Pop out" };
const PROP_LABEL: Record<AnimStep["prop"], string> = { x: "Horizontal movement", y: "Vertical movement", scale: "Scale", rotate: "Rotate", opacity: "Opacity" };
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const presetStart = (p: MotionPreset) => Math.min(...presetSteps(p).map((s) => s.t));

export function NumberField({ label, value, step = 0.1, min, max, unit, onCommit, testId }: { label: string; value: number; step?: number; min?: number; max?: number; unit?: string; onCommit: (v: number) => void; testId: string }) {
  const shown = round3(value);
  return (
    <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-gray-400">
      <span>{label}</span>
      <span className="flex h-8 items-center gap-1 rounded-[10px] bg-white/[0.06] px-2.5 focus-within:ring-1 focus-within:ring-white/40 max-sm:h-11">
        <input key={value} type="number" inputMode="decimal" defaultValue={shown} step={step} min={min} max={max} aria-label={label} data-testid={testId} className="h-full w-full min-w-0 bg-transparent text-sm text-white tabular-nums outline-none" onBlur={(e) => { const raw = e.currentTarget.value.trim(), v = Number(raw); if (raw && Number.isFinite(v) && v !== value) onCommit(v); e.currentTarget.value = String(shown); }} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
        {unit && <span className="text-gray-500">{unit}</span>}
      </span>
    </label>
  );
}

function MiniPreview({ frame, kids, targets, preset, width }: { frame: FrameNode; kids: readonly NativeNode[]; targets: readonly NativeNode[]; preset: MotionPreset; width: number }) {
  const reduced = !!useReducedMotion(), player = useMemo(() => new MotionPlayer(), []);
  const order = useMemo(() => new Map(targets.map((n, i) => [n.id, i])), [targets]);
  const posed = useMemo(() => kids.map((n) => (order.has(n.id) ? { ...n, anim: presetSteps(preset, { index: order.get(n.id)! }) } : { ...n, anim: undefined })), [kids, order, preset]);
  const length = round3(Math.max(...Array.from({ length: Math.max(1, targets.length) }, (_, index) => presetSteps(preset, { index })).flat().map((s) => s.t + s.dur)) + 0.6);
  useEffect(() => {
    player.open("audition", frame.id, length, reduced ? 0.18 : 0);
    if (!reduced) { player.setLoop(true); player.play(); }
    return () => player.close();
  }, [player, frame.id, length, reduced]);
  const s = width / frame.width, local = { ...frame, left: frame.width / 2, top: frame.height / 2 };
  return (
    <div aria-hidden className="relative overflow-hidden rounded-[8px] ring-1 ring-white/20" style={{ width, height: frame.height * s, background: frame.background ?? NO_FILL_CANVAS }}>
      <div className="pointer-events-none absolute top-0 left-0 origin-top-left" style={{ width: frame.width, height: frame.height, transform: `scale(${s})` }}>
        {posed.map((n) => <PosedNode key={n.id} frame={local} node={{ ...n, left: n.left - frame.left + frame.width / 2, top: n.top - frame.top + frame.height / 2 } as NativeNode} player={player} mini />)}
      </div>
    </div>
  );
}

export function MotionAudition({ tileWidth = 92 }: { tileWidth?: number }) {
  const host = useContext(MotionContext), [more, setMore] = useState(false);
  if (!host) return null;
  const { frame, kids, targets, chosen, readOnly } = host, none = targets.length === 0;
  const apply = (preset: MotionPreset) => host.act("motion.applyPreset", { preset, nodeIds: targets.map((n) => n.id) });
  const targetNote = (
    <p className="text-[11px] leading-4 text-gray-400" data-testid="motion-audition-target">
      {none ? "Add a layer to this frame to animate it." : readOnly ? `Previews on ${frame.name}. Pin to canvas to apply a preset.` : `Choose a preset to apply it to ${targets.length === 1 ? layerLabel(targets[0]!.name) || "1 layer" : `${targets.length} layers`}.`}
    </p>
  );
  const grid = (
    <div className="grid grid-cols-3 gap-2">
      {AUDITION_PRESETS.map((p) => readOnly ? (
        <figure key={p} data-testid={`motion-preset-${p}`} className="flex min-w-0 flex-col items-center gap-1.5 p-1.5 text-[11px] leading-4 text-gray-300"><MiniPreview frame={frame} kids={kids} targets={targets} preset={p} width={tileWidth} /><figcaption>{MOTION_PRESET_LABEL[p]}</figcaption></figure>
      ) : (
        <button key={p} type="button" disabled={none} aria-pressed={chosen === p} data-testid={`motion-preset-${p}`} onClick={() => apply(p)} className={cn("group flex min-w-0 flex-col items-center gap-1.5 rounded-[12px] p-1.5 text-[11px] leading-4 text-gray-300 transition-colors duration-150 hover:bg-white/[0.06] disabled:opacity-40 max-sm:min-h-11", chosen === p && "bg-white/[0.08] text-white ring-1 ring-white/25", focusRing)}>
          <MiniPreview frame={frame} kids={kids} targets={targets} preset={p} width={tileWidth} />
          {MOTION_PRESET_LABEL[p]}
          {chosen === p && <span data-testid="motion-preset-applied" className="inline-flex items-center gap-0.5 text-[10px] font-medium text-emerald-300"><Check className="size-3" aria-hidden /> Applied</span>}
        </button>
      ))}
    </div>
  );
  return (
    <div className="flex flex-col gap-2" data-testid="motion-audition" data-readonly={readOnly ? "" : undefined}>
      {readOnly ? <>{grid}{targetNote}</> : <>{targetNote}{grid}</>}
      {!readOnly && (
        <>
          <button type="button" aria-expanded={more} data-testid="motion-more-presets" onClick={() => setMore((m) => !m)} className={cn("flex h-7 w-fit items-center gap-1 rounded-full px-2 text-xs text-gray-400 hover:bg-white/10 hover:text-white max-sm:h-11", focusRing)}>
            More presets <ChevronDown className={cn("size-3.5 transition-transform duration-150", more && "rotate-180")} aria-hidden />
          </button>
          {more && (
            <div className="flex flex-wrap gap-1.5">
              {MORE_PRESETS.map((p) => <button key={p} type="button" disabled={none} aria-pressed={chosen === p} data-testid={`motion-preset-${p}`} onClick={() => apply(p)} className={cn("h-8 rounded-full px-3 text-xs text-gray-200 ring-1 ring-white/15 hover:bg-white/10 disabled:opacity-40 max-sm:h-11", chosen === p && "bg-white/85 text-[#0e0e0e] ring-0", focusRing)}>{MOTION_PRESET_LABEL[p]}{chosen === p ? " · Applied" : ""}</button>)}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function TimingControls() {
  const host = useContext(MotionContext);
  if (!host) return null;
  return (
    <div className="flex items-end gap-3" data-testid="motion-timing">
      <NumberField label="Length" unit="s" value={host.frame.durationS ?? MOTION_DEFAULTS.durationS} step={0.5} min={MOTION_LIMITS.minDurationS} max={MOTION_LIMITS.maxDurationS} testId="motion-duration" onCommit={(v) => host.act("motion.setTiming", { durationS: v })} />
      <div className="flex flex-col gap-1 text-xs text-gray-400">
        <span>Frame rate</span>
        <div className="flex h-8 items-center"><Segmented<24 | 30> label="Frame rate" value={host.frame.fps ?? MOTION_DEFAULTS.fps} options={[{ value: 24, label: "24" }, { value: 30, label: "30" }]} testId="motion-fps" onChange={(v) => host.act("motion.setTiming", { fps: v })} /></div>
      </div>
    </div>
  );
}

const valueText = (s: AnimStep) => { const f = (v: number) => (s.prop === "opacity" || s.prop === "scale" ? `${Math.round(v * 100)}%` : s.prop === "rotate" ? `${round3(v)}°` : `${round3(v)}px`); return `${f(s.from)} → ${f(s.to)}`; };

function presetOf(steps: readonly AnimStep[]): MotionPreset | null {
  const t0 = Math.min(...steps.map((s) => s.t));
  const norm = (xs: readonly AnimStep[], from: number) => JSON.stringify(xs.map((s) => ({ ...s, t: round3(s.t - from) })).sort((a, b) => a.prop.localeCompare(b.prop)));
  const mine = norm(steps, t0);
  return MOTION_PRESETS.find((p) => round3(t0 - presetStart(p)) >= 0 && norm(presetSteps(p), presetStart(p)) === mine) ?? null;
}

function NodeSteps({ node, durationS }: { node: NativeNode & { anim: AnimStep[] }; durationS: number }) {
  const host = useContext(MotionContext)!, steps = node.anim, current = presetOf(steps);
  const write = (next: AnimStep[]) => host.act("motion.setSteps", { nodeId: node.id, steps: next });
  const patch = (i: number, p: Partial<AnimStep>) => write(steps.map((s, j) => (j === i ? { ...s, ...p } : s)));
  const swap = (preset: MotionPreset) => { const t0 = round3(Math.max(0, Math.min(...steps.map((s) => s.t)) - (current ? presetStart(current) : 0))); write(presetSteps(preset).map((s) => ({ ...s, t: round3(s.t + t0) }))); };
  return (
    <li className="flex flex-col gap-2 rounded-[12px] bg-white/[0.03] p-2.5" data-testid={`motion-steps-${node.id}`}>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm text-white">{node.name || (node.type === "text" ? "Text" : "Layer")}</span>
        <label className="relative flex items-center">
          <span className="sr-only">Preset for {node.name || "this layer"}</span>
          <select value={current ?? ""} data-testid={`motion-swap-${node.id}`} onChange={(e) => e.target.value && swap(e.target.value as MotionPreset)} className={cn("h-7 appearance-none rounded-full bg-white/[0.06] py-0 pr-7 pl-3 text-xs text-gray-200 max-sm:h-11", focusRing)}>
            {!current && <option value="">Custom</option>}
            {MOTION_PRESETS.map((p) => <option key={p} value={p}>{MOTION_PRESET_LABEL[p]}</option>)}
          </select>
          <ChevronDown className="pointer-events-none absolute right-2 size-3.5 text-gray-400" aria-hidden />
        </label>
        <button type="button" data-testid={`motion-clear-${node.id}`} aria-label={`Clear the animation on ${node.name || "this layer"}`} title="Clear" onClick={() => host.act("motion.clearNode", { nodeId: node.id })} className={cn("grid size-7 place-items-center rounded-full text-gray-400 hover:bg-white/10 hover:text-white max-sm:size-11", focusRing)}><X className="size-3.5" aria-hidden /></button>
      </div>
      <ol className="flex flex-col gap-2">
        {steps.map((s, i) => {
          const left = Math.min(100, (s.t / durationS) * 100), width = Math.max(1.5, Math.min(100 - left, (s.dur / durationS) * 100));
          return (
            <li key={i} className="flex flex-col gap-1.5" data-testid={`motion-step-${node.id}-${i}`}>
              <div className="flex items-baseline justify-between text-[11px] leading-4"><span className="text-gray-300">{PROP_LABEL[s.prop]}</span><span className="text-gray-500 tabular-nums">{valueText(s)}</span></div>
              <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-white/[0.06]" aria-hidden><span className="absolute inset-y-0 rounded-full bg-[rgb(var(--brand))]" style={{ left: `${left}%`, width: `${width}%` }} /></div>
              <div className="flex items-end gap-2">
                <NumberField label="Start" unit="s" value={s.t} step={0.05} min={0} max={MOTION_LIMITS.maxDurationS} testId={`motion-step-${node.id}-${i}-t`} onCommit={(v) => patch(i, { t: round3(Math.max(0, v)) })} />
                <NumberField label="Length" unit="s" value={s.dur} step={0.05} min={0.05} max={MOTION_LIMITS.maxDurationS} testId={`motion-step-${node.id}-${i}-dur`} onCommit={(v) => patch(i, { dur: round3(Math.max(0.05, v)) })} />
                <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-gray-400">
                  <span>Ease</span>
                  <select value={s.ease} aria-label="Ease" data-testid={`motion-step-${node.id}-${i}-ease`} onChange={(e) => patch(i, { ease: e.target.value as EaseName })} className={cn("h-8 w-full min-w-0 rounded-[10px] bg-white/[0.06] px-2 text-sm text-white max-sm:h-11", focusRing)}>
                    {(Object.keys(EASES) as EaseName[]).map((e) => <option key={e} value={e}>{EASE_LABEL[e]}</option>)}
                  </select>
                </label>
              </div>
            </li>
          );
        })}
      </ol>
    </li>
  );
}

export function StepList() {
  const host = useContext(MotionContext);
  if (!host) return null;
  const animated = host.kids.filter((n): n is NativeNode & { anim: AnimStep[] } => !!n.anim?.length);
  return animated.length ? <ul className="flex flex-col gap-2" data-testid="motion-steps">{animated.map((n) => <NodeSteps key={n.id} node={n} durationS={host.frame.durationS ?? MOTION_DEFAULTS.durationS} />)}</ul>
    : <p className="text-xs text-gray-500" data-testid="motion-steps-empty">Nothing moves yet. Pick a preset above.</p>;
}
