import { execFile } from "node:child_process";
import { ComponentStore, getStore } from "@stash/data";
import { resolveFfmpeg } from "@stash/maker/clip";
import type { ComponentArtifact, ComponentRuntime, MotionWindow, StashItem, StoreScope } from "@stash/schema";
import { findItem } from "@/library/server/catalog";
import { AgentHttpError } from "./errors";
import { sampleMotionResult, VIEW_VIDEO_FORMAT_WHITELIST } from "./motion-samples";
import { resolveVideoMedia } from "./sources";

export type VideoCoverage = "clip" | "window" | "partial" | "synthetic";

export interface VideoToComponentInput {
  itemId: string;
  part?: string | null;
  title?: string;
  instructions?: string;
  runtime?: ComponentRuntime;
  startMs?: number;
  endMs?: number;
  sampleFrames?: number;
}

export interface VideoToComponentOutput {
  artifact: ComponentArtifact;
  interactionModel: Record<string, unknown>;
  keyframes: number;
  observed?: boolean;
  coverage?: VideoCoverage;
  warnings: string[];
}

interface ProbeMeta {
  width: number;
  height: number;
  durationMs: number;
  fps: number;
}

const DEFAULT_PALETTE = ["#0F172A", "#1E293B", "#38BDF8", "#F8FAFC", "#94A3B8"] as const;
const HEX6 = /^#[0-9a-f]{6}$/i;

function parseRate(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const parts = raw.split("/");
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
      const fps = num / den;
      return fps > 0 && fps <= 240 ? Math.round(fps * 100) / 100 : null;
    }
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 && n <= 240 ? Math.round(n * 100) / 100 : null;
}

function probeVideo(ffprobeBin: string, file: string): Promise<Partial<ProbeMeta> | null> {
  return new Promise((resolve) => {
    const args = [
      "-v", "error",
      "-protocol_whitelist", "file",
      "-format_whitelist", VIEW_VIDEO_FORMAT_WHITELIST,
      "-select_streams", "v:0",
      "-show_entries", "stream=width,height,r_frame_rate,avg_frame_rate,duration",
      "-show_entries", "format=duration",
      "-of", "json",
      `file:${file}`,
    ];
    execFile(
      ffprobeBin,
      args,
      { timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 256 * 1024, env: { PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        try {
          const parsed = JSON.parse(stdout) as {
            streams?: Array<{ width?: number; height?: number; avg_frame_rate?: string; r_frame_rate?: string; duration?: string }>;
            format?: { duration?: string };
          };
          const stream = parsed.streams?.[0];
          const width = typeof stream?.width === "number" && stream.width > 0 ? Math.round(stream.width) : undefined;
          const height = typeof stream?.height === "number" && stream.height > 0 ? Math.round(stream.height) : undefined;
          const durSec = Number(stream?.duration ?? parsed.format?.duration);
          const durationMs = Number.isFinite(durSec) && durSec > 0 ? Math.round(durSec * 1000) : undefined;
          const fps = parseRate(stream?.avg_frame_rate) ?? parseRate(stream?.r_frame_rate) ?? undefined;
          resolve({ width, height, durationMs, fps });
        } catch {
          resolve(null);
        }
      },
    );
  });
}

function derivePalette(item: StashItem): string[] {
  const valid = item.colors
    .map((c) => c.trim().slice(0, 7).toUpperCase())
    .filter((c) => HEX6.test(c));
  const unique = [...new Set(valid)];
  if (unique.length >= 3) {
    return [unique[0]!, unique[1]!, unique[2]!, unique[3] ?? "#F8FAFC", unique[4] ?? "#94A3B8"];
  }
  if (unique.length > 0) {
    return [DEFAULT_PALETTE[0], DEFAULT_PALETTE[1], unique[0]!, DEFAULT_PALETTE[3], unique[1] ?? DEFAULT_PALETTE[4]];
  }
  return [...DEFAULT_PALETTE];
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function metadataFromItem(item: StashItem): ProbeMeta {
  const payload = item.payload as { width?: number | null; height?: number | null; durationS?: number | null };
  const width = typeof payload.width === "number" && payload.width > 0 ? Math.round(payload.width) : 1280;
  const height = typeof payload.height === "number" && payload.height > 0 ? Math.round(payload.height) : 720;
  const durationMs = typeof payload.durationS === "number" && payload.durationS > 0 ? Math.round(payload.durationS * 1000) : 4000;
  return { width, height, durationMs, fps: 30 };
}

interface StateDef {
  id: string;
  label: string;
  timeMs: number;
  progress: number;
  scale: number;
  translateY: number;
  glow: number;
  description: string;
}

function downsampleFrames(times: number[], maxCount: number): number[] {
  if (times.length <= maxCount) return times;
  if (maxCount <= 1) return [times[0]!];
  const out: number[] = [];
  for (let i = 0; i < maxCount; i++) {
    const idx = Math.round((i * (times.length - 1)) / (maxCount - 1));
    out.push(times[idx]!);
  }
  return out;
}

function buildStates(
  durationMs: number,
  frameTimesMs: number[],
  peakChangesMs: number[],
  spanStartMs = 0,
  spanEndMs = durationMs,
): StateDef[] {
  const safeSpan = Math.max(400, spanEndMs - spanStartMs);
  const t0 = frameTimesMs[0] ?? spanStartMs;
  const sortedPeaks = [...peakChangesMs].sort((a, b) => a - b);
  const t1 = sortedPeaks[0] ?? Math.round(spanStartMs + safeSpan * 0.28);
  const t2 = sortedPeaks[1] ?? Math.round(spanStartMs + safeSpan * 0.62);
  const t3 = frameTimesMs.at(-1) ?? spanEndMs;

  const pct = (ms: number) => Math.max(0, Math.min(1, Number(((ms - spanStartMs) / safeSpan).toFixed(3))));
  return [
    {
      id: "idle",
      label: "Idle",
      timeMs: t0,
      progress: pct(t0),
      scale: 1,
      translateY: 0,
      glow: 0.25,
      description: "Resting state extracted from opening keyframe.",
    },
    {
      id: "hover",
      label: "Hover",
      timeMs: t1,
      progress: pct(t1),
      scale: 1.03,
      translateY: -6,
      glow: 0.55,
      description: "Anticipation state aligned to first motion change.",
    },
    {
      id: "active",
      label: "Active",
      timeMs: t2,
      progress: pct(t2),
      scale: 1.06,
      translateY: -12,
      glow: 0.85,
      description: "Primary peak interaction state driven by largest motion delta.",
    },
    {
      id: "complete",
      label: "Settled",
      timeMs: t3,
      progress: pct(t3),
      scale: 1.01,
      translateY: -2,
      glow: 0.4,
      description: "Settled exit state anchored to closing keyframe.",
    },
  ];
}

function generateCss(
  palette: string[],
  durationMs: number,
  states: StateDef[],
  aspectRatio: string,
): string {
  const [bg, surface, accent, text, muted] = palette;
  const p1 = Math.max(10, Math.min(45, Math.round((states[1]?.progress ?? 0.28) * 100)));
  const p2 = Math.max(p1 + 10, Math.min(85, Math.round((states[2]?.progress ?? 0.62) * 100)));
  return `:root {
  --v2c-bg: ${bg};
  --v2c-surface: ${surface};
  --v2c-accent: ${accent};
  --v2c-text: ${text};
  --v2c-muted: ${muted};
  --v2c-duration: ${Math.max(800, durationMs)}ms;
  --v2c-speed: 1;
}

@keyframes v2c-stage-motion {
  0% { transform: translateY(0px) scale(1); box-shadow: 0 12px 32px rgba(0, 0, 0, 0.28); }
  ${p1}% { transform: translateY(-6px) scale(1.03); box-shadow: 0 20px 44px rgba(0, 0, 0, 0.36); }
  ${p2}% { transform: translateY(-12px) scale(1.06); box-shadow: 0 28px 56px color-mix(in srgb, var(--v2c-accent) 34%, transparent); }
  100% { transform: translateY(-2px) scale(1.01); box-shadow: 0 14px 36px rgba(0, 0, 0, 0.3); }
}

.v2c-shell {
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  background: var(--v2c-bg);
  color: var(--v2c-text);
  border-radius: 20px;
  padding: 20px;
  display: grid;
  gap: 16px;
  border: 1px solid color-mix(in srgb, var(--v2c-text) 12%, transparent);
  box-sizing: border-box;
  width: 100%;
  max-width: 720px;
}

.v2c-stage {
  position: relative;
  aspect-ratio: ${aspectRatio};
  min-height: 220px;
  border-radius: 14px;
  background: radial-gradient(circle at 20% 20%, color-mix(in srgb, var(--v2c-accent) 26%, var(--v2c-surface)), var(--v2c-surface));
  overflow: hidden;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  padding: 20px;
  cursor: pointer;
  transition: transform 320ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 320ms cubic-bezier(0.22, 1, 0.36, 1);
  border: 1px solid color-mix(in srgb, var(--v2c-accent) 32%, transparent);
}

.v2c-stage[data-playing="true"] {
  animation: v2c-stage-motion calc(var(--v2c-duration) / var(--v2c-speed)) cubic-bezier(0.22, 1, 0.36, 1) infinite alternate;
}

.v2c-stage[data-state="hover"] { transform: translateY(-6px) scale(1.03); }
.v2c-stage[data-state="active"] { transform: translateY(-12px) scale(1.06); border-color: var(--v2c-accent); }
.v2c-stage[data-state="complete"] { transform: translateY(-2px) scale(1.01); }

.v2c-badge {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  align-self: flex-start;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
  background: color-mix(in srgb, var(--v2c-accent) 20%, transparent);
  color: var(--v2c-text);
}

.v2c-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: var(--v2c-accent);
}

.v2c-title {
  margin: 0;
  font-size: clamp(20px, 3vw, 28px);
  line-height: 1.15;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.v2c-subtitle {
  margin: 6px 0 0;
  font-size: 13px;
  color: var(--v2c-muted);
}

.v2c-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.v2c-btn {
  appearance: none;
  border: 1px solid color-mix(in srgb, var(--v2c-text) 16%, transparent);
  background: var(--v2c-surface);
  color: var(--v2c-text);
  border-radius: 10px;
  padding: 6px 12px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.v2c-btn[data-active="true"] {
  background: var(--v2c-accent);
  color: #090D16;
  border-color: var(--v2c-accent);
}

.v2c-scrubber {
  flex: 1 1 160px;
  accent-color: var(--v2c-accent);
}
`;
}

function generateHtmlCode(title: string, subtitle: string, states: StateDef[], defaultProps: Record<string, unknown>, durationMs: number): string {
  const safeTitle = escapeHtml(title);
  const safeSubtitle = escapeHtml(subtitle);
  const statesJson = JSON.stringify(states).replace(/</g, "\\u003c");
  const propsJson = JSON.stringify(defaultProps).replace(/</g, "\\u003c");
  return `<div class="v2c-shell" data-v2c-root>
  <div class="v2c-stage" tabindex="0" role="button" aria-label="Interactive motion preview" data-stage data-state="idle" data-playing="true">
    <span class="v2c-badge"><span class="v2c-dot"></span><span data-state-label>Idle</span></span>
    <div>
      <h2 class="v2c-title" data-headline>${safeTitle}</h2>
      <p class="v2c-subtitle" data-subtitle>${safeSubtitle}</p>
    </div>
  </div>
  <div class="v2c-controls">
    <button type="button" class="v2c-btn" data-toggle-play data-active="true">Pause</button>
    <input type="range" class="v2c-scrubber" min="0" max="${Math.max(100, durationMs)}" value="0" aria-label="Scrub timeline" data-scrubber />
    <div class="v2c-controls" data-state-buttons>
      ${states.map((s, i) => `<button type="button" class="v2c-btn" data-select-state="${escapeHtml(s.id)}" data-active="${i === 0 ? "true" : "false"}">${escapeHtml(s.label)}</button>`).join("")}
    </div>
  </div>
</div>
<script>
(() => {
  const states = ${statesJson};
  const initialExternal =
    window.stashWidget && typeof window.stashWidget.getProps === "function"
      ? window.stashWidget.getProps()
      : (window.STASH_PROPS || {});
  const props = Object.assign(${propsJson}, initialExternal || {});
  const root = document.querySelector("[data-v2c-root]");
  if (!root) return;
  const stage = root.querySelector("[data-stage]");
  const labelEl = root.querySelector("[data-state-label]");
  const headlineEl = root.querySelector("[data-headline]");
  const playBtn = root.querySelector("[data-toggle-play]");
  const scrubber = root.querySelector("[data-scrubber]");
  const stateBtns = Array.from(root.querySelectorAll("[data-select-state]"));
  let stateIndex = 0;
  let playing = Boolean(props.autoplay);

  function applyProps(next) {
    Object.assign(props, next || {});
    root.style.setProperty("--v2c-accent", String(props.accentColor || "#38BDF8"));
    root.style.setProperty("--v2c-speed", String(Math.max(0.25, Math.min(3, Number(props.speed) || 1))));
    if (headlineEl && typeof props.headline === "string") headlineEl.textContent = props.headline;
    if (next && "autoplay" in next) playing = Boolean(props.autoplay);
    sync();
  }

  function setState(idx) {
    stateIndex = (idx + states.length) % states.length;
    const st = states[stateIndex];
    if (stage) stage.dataset.state = st.id;
    if (labelEl) labelEl.textContent = st.label + " · " + st.timeMs + "ms";
    if (scrubber) scrubber.value = String(st.timeMs);
    for (const btn of stateBtns) btn.dataset.active = String(btn.dataset.selectState === st.id);
  }

  function sync() {
    if (stage) stage.dataset.playing = String(playing);
    if (playBtn) {
      playBtn.textContent = playing ? "Pause" : "Play";
      playBtn.dataset.active = String(playing);
    }
  }

  stage?.addEventListener("pointerenter", () => { if (props.interactive) setState(1); });
  stage?.addEventListener("pointerleave", () => { if (props.interactive && !playing) setState(0); });
  stage?.addEventListener("click", () => { if (props.interactive) { playing = false; setState(stateIndex + 1); sync(); } });
  stage?.addEventListener("keydown", (ev) => {
    if (!props.interactive) return;
    if (ev.key === " ") { ev.preventDefault(); playing = !playing; sync(); }
    if (ev.key === "ArrowRight") { playing = false; setState(stateIndex + 1); sync(); }
    if (ev.key === "ArrowLeft") { playing = false; setState(stateIndex - 1); sync(); }
  });
  playBtn?.addEventListener("click", () => { playing = !playing; sync(); });
  scrubber?.addEventListener("input", () => {
    playing = false;
    const t = Number(scrubber.value);
    let best = 0;
    for (let i = 0; i < states.length; i++) if (Math.abs(states[i].timeMs - t) < Math.abs(states[best].timeMs - t)) best = i;
    setState(best);
    sync();
  });
  for (const btn of stateBtns) {
    btn.addEventListener("click", () => {
      const idx = states.findIndex((s) => s.id === btn.dataset.selectState);
      if (idx >= 0) { playing = false; setState(idx); sync(); }
    });
  }
  if (window.stashWidget && typeof window.stashWidget.onProps === "function") {
    window.stashWidget.onProps(applyProps);
  }
  setState(0);
  applyProps(props);
})();
</script>`;
}

function generateReactCode(title: string, subtitle: string, states: StateDef[], defaultProps: Record<string, unknown>, durationMs: number): string {
  const statesJson = JSON.stringify(states, null, 2);
  const accent = JSON.stringify(defaultProps.accentColor ?? "#38BDF8");
  const headline = JSON.stringify(title);
  const sub = JSON.stringify(subtitle);
  return `import React, { useEffect, useMemo, useState } from "react";

const STATES = ${statesJson};
const DURATION_MS = ${Math.max(400, durationMs)};

export default function VideoMotionComponent({
  speed = 1,
  autoplay = true,
  accentColor = ${accent},
  headline = ${headline},
  interactive = true,
}) {
  const [stateIndex, setStateIndex] = useState(0);
  const [playing, setPlaying] = useState(Boolean(autoplay));
  const current = STATES[stateIndex] || STATES[0];

  useEffect(() => {
    setPlaying(Boolean(autoplay));
  }, [autoplay]);

  const style = useMemo(
    () => ({
      "--v2c-accent": accentColor,
      "--v2c-speed": String(Math.max(0.25, Math.min(3, Number(speed) || 1))),
    }),
    [accentColor, speed],
  );

  const selectByTime = (ms) => {
    setPlaying(false);
    let best = 0;
    for (let i = 0; i < STATES.length; i++) {
      if (Math.abs(STATES[i].timeMs - ms) < Math.abs(STATES[best].timeMs - ms)) best = i;
    }
    setStateIndex(best);
  };

  return (
    <div className="v2c-shell" style={style}>
      <div
        className="v2c-stage"
        role="button"
        tabIndex={0}
        data-state={current.id}
        data-playing={String(playing)}
        onPointerEnter={() => interactive && setStateIndex(1)}
        onPointerLeave={() => interactive && !playing && setStateIndex(0)}
        onClick={() => {
          if (!interactive) return;
          setPlaying(false);
          setStateIndex((i) => (i + 1) % STATES.length);
        }}
        onKeyDown={(e) => {
          if (!interactive) return;
          if (e.key === " ") { e.preventDefault(); setPlaying((p) => !p); }
          if (e.key === "ArrowRight") { setPlaying(false); setStateIndex((i) => (i + 1) % STATES.length); }
          if (e.key === "ArrowLeft") { setPlaying(false); setStateIndex((i) => (i - 1 + STATES.length) % STATES.length); }
        }}
      >
        <span className="v2c-badge">
          <span className="v2c-dot" />
          <span>{current.label} · {current.timeMs}ms</span>
        </span>
        <div>
          <h2 className="v2c-title">{headline}</h2>
          <p className="v2c-subtitle">{${sub}}</p>
        </div>
      </div>

      <div className="v2c-controls">
        <button type="button" className="v2c-btn" data-active={String(playing)} onClick={() => setPlaying((p) => !p)}>
          {playing ? "Pause" : "Play"}
        </button>
        <input
          type="range"
          className="v2c-scrubber"
          min={0}
          max={DURATION_MS}
          value={current.timeMs}
          aria-label="Scrub motion timeline"
          onChange={(e) => selectByTime(Number(e.target.value))}
        />
        {STATES.map((s, i) => (
          <button
            key={s.id}
            type="button"
            className="v2c-btn"
            data-active={String(i === stateIndex)}
            onClick={() => { setPlaying(false); setStateIndex(i); }}
          >
            {s.label}
          </button>
        ))}
      </div>
    </div>
  );
}
`;
}

function generateDeclarativeCode(
  title: string,
  subtitle: string,
  states: StateDef[],
  palette: string[],
  durationMs: number,
): string {
  return JSON.stringify(
    {
      type: "card",
      title: "{{headline}}",
      style: { background: palette[0] ?? "#0F172A", borderColor: palette[2] ?? "#38BDF8" },
      children: [
        {
          type: "row",
          children: [
            { type: "badge", text: "State: {{activeState}}" },
            { type: "badge", text: `Duration: ${(durationMs / 1000).toFixed(1)}s` },
            { type: "badge", text: "Speed: {{speed}}x" },
          ],
        },
        { type: "text", text: subtitle || title },
        { type: "progress", prop: "progressPct", value: 0 },
        {
          type: "row",
          children: states.map((s) => ({
            type: "button",
            label: `${s.label} (${s.timeMs}ms)`,
            setProp: {
              activeState: s.id,
              progressPct: Math.round(s.progress * 100),
              autoplay: false,
            },
            emit: "select_state",
            payload: { state: s.id, timeMs: s.timeMs },
          })),
        },
        { type: "divider" },
        {
          type: "row",
          children: [
            { type: "toggle", prop: "autoplay", label: "Autoplay loop" },
            { type: "toggle", prop: "interactive", label: "Interactive" },
          ],
        },
        { type: "text", text: "Timeline progress ({{progressPct}}%)" },
        { type: "slider", prop: "progressPct", min: 0, max: 100, step: 1, value: 0 },
        { type: "text", text: "Playback speed ({{speed}}x)" },
        { type: "slider", prop: "speed", min: 0.25, max: 3, step: 0.25, value: 1 },
        {
          type: "row",
          children: palette.slice(0, 5).map((hex, i) => ({
            type: "swatch",
            color: hex,
            label: i === 2 ? `Accent ${hex}` : hex,
          })),
        },
      ],
    },
    null,
    2,
  );
}

/**
 * `commit`, when given, wraps the one store write (the component's create), so a caller can make it commit only
 * together with something else in the same transaction (an agent run's recorded change). Without it the create runs
 * as before.
 */
export async function videoToComponent(
  scope: StoreScope, input: VideoToComponentInput, commit: <T>(write: () => T) => T = (write) => write(),
): Promise<VideoToComponentOutput> {
  if (input.startMs !== undefined && (!Number.isInteger(input.startMs) || input.startMs < 0)) {
    throw new AgentHttpError(400, "startMs must be a non-negative integer");
  }
  if (input.endMs !== undefined && (!Number.isInteger(input.endMs) || input.endMs <= 0)) {
    throw new AgentHttpError(400, "endMs must be a positive integer");
  }
  if (input.startMs !== undefined && input.endMs !== undefined && input.endMs <= input.startMs) {
    throw new AgentHttpError(400, "endMs must be greater than startMs");
  }

  const store = getStore(scope);
  let item: StashItem | null = store.getItem(input.itemId);
  if (!item) {
    try {
      item = findItem(input.itemId, store);
    } catch {
      item = null;
    }
  }
  if (!item) {
    throw new AgentHttpError(404, `item ${input.itemId} not found`);
  }

  const part = input.part ?? null;
  const video = resolveVideoMedia(item, part, store);
  if (!video) {
    if (part) {
      throw new AgentHttpError(
        422,
        `item ${item.id} part "${part}" does not reference playable video or animated media; video_to_component requires a video, motion, or animated gif source`,
      );
    }
    if (item.kind !== "video" && item.kind !== "motion" && item.kind !== "gif") {
      throw new AgentHttpError(
        422,
        `item ${item.id} (kind "${item.kind}") is not a video or animated item; video_to_component requires a video, motion, or animated gif source`,
      );
    }
  }

  const warnings: string[] = [];
  const runtime: ComponentRuntime = input.runtime ?? "html";
  const desiredFrames = input.sampleFrames !== undefined ? Math.max(1, Math.min(16, Math.floor(input.sampleFrames))) : undefined;
  const baseMeta = metadataFromItem(item);
  let width = baseMeta.width;
  let height = baseMeta.height;
  let durationMs = baseMeta.durationMs;
  let fps = baseMeta.fps;
  let frameTimesMs: number[] = [];
  let largestChangesMs: number[] = [];
  let analyzedFrames = 0;
  let confidence = 0.55;
  let observed = false;
  let coverage: VideoCoverage = "synthetic";
  let motionWindow: MotionWindow | undefined;

  // Stage 1: Locate video, probe metadata & extract adaptive keyframes
  if (video?.kind === "local") {
    const tools = resolveFfmpeg();
    if (tools) {
      const probed = await probeVideo(tools.ffprobe, video.file);
      if (probed) {
        if (probed.width) width = probed.width;
        if (probed.height) height = probed.height;
        if (probed.durationMs) durationMs = probed.durationMs;
        if (probed.fps) fps = probed.fps;
        confidence = 0.7;
      } else {
        warnings.push("ffprobe could not read stream metadata; used item fallback dimensions");
      }
    } else {
      warnings.push("ffmpeg/ffprobe unavailable on this machine; used item fallback metadata");
    }

    if (input.startMs !== undefined || input.endMs !== undefined) {
      const winStart = input.startMs ?? 0;
      const winEnd = input.endMs ?? Math.max(winStart + 1000, durationMs);
      if (winEnd <= winStart) {
        throw new AgentHttpError(400, "endMs must be greater than startMs");
      }
      motionWindow = { startMs: winStart, endMs: winEnd };
    }

    const sampled = await sampleMotionResult(video.file, motionWindow);
    if (sampled.ok) {
      observed = true;
      coverage = sampled.motion.coverage;
      frameTimesMs = desiredFrames !== undefined ? downsampleFrames(sampled.motion.frameTimesMs, desiredFrames) : sampled.motion.frameTimesMs;
      largestChangesMs = sampled.motion.largestChangesMs;
      analyzedFrames = sampled.motion.analyzedFrames;
      if (sampled.motion.lastFrameMs > durationMs) durationMs = sampled.motion.lastFrameMs;
      confidence = coverage === "partial" ? 0.78 : 0.88;
    } else {
      warnings.push(`motion keyframe extraction fell back (${sampled.reason}); synthesized evenly-spaced keyframes`);
    }
  } else if (video?.kind === "remote") {
    warnings.push("video media is remote; synthesized component from item metadata without local frame decode");
  } else {
    warnings.push("item has no local video stream; synthesized fallback timing from item metadata");
  }

  if (!motionWindow && (input.startMs !== undefined || input.endMs !== undefined)) {
    const winStart = input.startMs ?? 0;
    const winEnd = input.endMs ?? Math.max(winStart + 1000, durationMs);
    if (winEnd <= winStart) {
      throw new AgentHttpError(400, "endMs must be greater than startMs");
    }
    motionWindow = { startMs: winStart, endMs: winEnd };
  }

  const spanStartMs = motionWindow?.startMs ?? 0;
  const spanEndMs = motionWindow?.endMs ?? durationMs;
  const spanDurationMs = Math.max(400, spanEndMs - spanStartMs);

  if (!frameTimesMs.length) {
    observed = false;
    coverage = "synthetic";
    const count = desiredFrames ?? 6;
    if (count === 1) {
      frameTimesMs = [spanStartMs];
    } else {
      frameTimesMs = Array.from({ length: count }, (_, i) => Math.round(spanStartMs + (spanDurationMs * i) / (count - 1)));
    }
    largestChangesMs = [
      Math.round(spanStartMs + spanDurationMs * 0.28),
      Math.round(spanStartMs + spanDurationMs * 0.62),
    ];
    analyzedFrames = 0;
  }

  // Stage 2: Build structured InteractionModel
  const palette = derivePalette(item);
  const states = buildStates(durationMs, frameTimesMs, largestChangesMs, spanStartMs, spanEndMs);
  const title = (input.title?.trim() || `${item.title} Component`).slice(0, 200);
  const subtitle = input.instructions?.trim()
    ? input.instructions.trim().slice(0, 220)
    : `Interactive ${width}×${height} motion component (${frameTimesMs.length} ${observed ? "observed" : "synthetic"} keyframes · ${(spanDurationMs / 1000).toFixed(1)}s)`;
  const aspectRatio = `${width} / ${height}`;

  const interactionModel: Record<string, unknown> = {
    sourceItemId: item.id,
    part,
    width,
    height,
    durationMs,
    fps,
    window: motionWindow ? { startMs: motionWindow.startMs, endMs: motionWindow.endMs } : null,
    observed,
    coverage,
    syntheticFallback: !observed,
    states,
    transitions: [
      { from: "idle", to: "hover", trigger: "pointerenter", durationMs: 280, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
      { from: "hover", to: "active", trigger: "click", durationMs: 360, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
      { from: "active", to: "complete", trigger: "timeline", durationMs: Math.max(400, Math.round(spanDurationMs * 0.38)), easing: "cubic-bezier(0.4, 0, 0.2, 1)" },
      { from: "complete", to: "idle", trigger: "reset", durationMs: 260, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    ],
    triggers: ["hover", "click", "play", "scrub", "keyboard"],
    palette,
    confidence,
    frameTimesMs,
    observedFrames: observed ? frameTimesMs : [],
    peakChangesMs: largestChangesMs,
    analyzedFrames,
    sampleFrames: desiredFrames ?? frameTimesMs.length,
    aspectRatio,
    instructions: input.instructions?.trim() || null,
  };

  // Stage 3: Generate clean interactive component code, CSS, and configurable props
  const propsSchema: Record<string, unknown> = {
    type: "object",
    properties: {
      speed: { type: "number", minimum: 0.25, maximum: 3, default: 1, title: "Playback speed" },
      autoplay: { type: "boolean", default: true, title: "Autoplay loop" },
      accentColor: { type: "string", format: "color", default: palette[2], title: "Accent color" },
      headline: { type: "string", maxLength: 160, default: title, title: "Headline" },
      interactive: { type: "boolean", default: true, title: "Interactive hover & click" },
      ...(runtime === "declarative"
        ? {
            activeState: { type: "string", enum: states.map((s) => s.id), default: states[0]?.id ?? "idle", title: "Active state" },
            progressPct: { type: "number", minimum: 0, maximum: 100, default: Math.round((states[0]?.progress ?? 0) * 100), title: "Timeline progress" },
          }
        : {}),
    },
  };
  const defaultProps: Record<string, unknown> = {
    speed: 1,
    autoplay: true,
    accentColor: palette[2],
    headline: title,
    interactive: true,
    ...(runtime === "declarative"
      ? {
          activeState: states[0]?.id ?? "idle",
          progressPct: Math.round((states[0]?.progress ?? 0) * 100),
        }
      : {}),
  };

  const css = generateCss(palette, spanDurationMs, states, aspectRatio);
  const code =
    runtime === "react"
      ? generateReactCode(title, subtitle, states, defaultProps, spanDurationMs)
      : runtime === "declarative"
        ? generateDeclarativeCode(title, subtitle, states, palette, spanDurationMs)
        : generateHtmlCode(title, subtitle, states, defaultProps, spanDurationMs);

  // Stage 4 & 5: Save versioned ComponentArtifact via ComponentStore
  const artifact = commit(() => new ComponentStore(store).create({
    title,
    runtime,
    code,
    css,
    propsSchema,
    defaultProps,
    sourceItemId: item.id,
    interactionModel,
  }));

  return {
    artifact,
    interactionModel,
    keyframes: frameTimesMs.length,
    observed,
    coverage,
    warnings,
  };
}
