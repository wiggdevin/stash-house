import { useEffect, useLayoutEffect, useImperativeHandle, useMemo, useRef, useState, type RefObject } from "react";
import { ChevronDown, Diamond, Hand, Pause, Play, Repeat, RotateCcw, StepBack, StepForward } from "lucide-react";
import { appPath, type MotionStudioEdit } from "@stash/schema";
import { Button, IconButton, focusRing } from "@/ui";
import type { Project } from "./client";
import { activeRange } from "./properties";
import { interactionsLine, type Preview } from "./preview";
import { Segments } from "@/maker-canvas/fields";
import "./studio.css";
import { ResultFrame } from "./ResultFrame";
import { TryFrame } from "./TryFrame";

interface StageProps {
  project: Project;
  preview?: Preview;
  /** The version shown. The same one can come again with fresh media addresses, as a new generation. */
  revision: number;
  running: boolean;
  selection: string[];
  select(ids: string[]): void;
  move?: (edit: MotionStudioEdit) => Promise<boolean>;
  score: React.ReactNode;
  notice: React.ReactNode;
  generation: number;
  refresh(generation: number): Promise<number | undefined>;
  onTime(t: number): void;
  jump: RefObject<((t: number) => void) | null>;
  playhead: RefObject<number>;
}

const seconds = (ms: number) => (ms / 1000).toFixed(3);
const fit = (width: number, height: number) => ({
  aspectRatio: `${width}/${height}`, maxWidth: `${100 * width / height}cqh`,
});

export function Stage({ project, preview: incoming, revision, running, selection, select, move, playhead, generation: next, refresh, onTime, jump, score, notice }: StageProps) {
  // Keep pointer capture alive if blurring an inspector field saves a new version.
  const [pinned, pin] = useState<{ preview: Preview; generation: number }>();
  const preview = pinned?.preview ?? incoming;
  const generation = pinned?.generation ?? next;
  const range = useMemo(() => preview && selection.length ? activeRange(preview, selection) : undefined, [preview, selection]);
  const { source } = project;
  const { spec } = preview ?? {};
  const duration = Math.max(source.durationMs, spec?.durationMs ?? 0);
  const video = useRef<HTMLVideoElement>(null);
  const toTry = useRef<HTMLButtonElement>(null);
  const [t, setTime] = useState(Math.min(playhead.current, duration));
  const [speed, setSpeed] = useState(1);
  const [loop, setLoop] = useState(true);
  const [pane, setPane] = useState("component");
  const [trying, setTrying] = useState(false);
  const [plays, setPlays] = useState(0);
  const [still, setStill] = useState(() => !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  const [shown, setShown] = useState<{ generation: number; preview: Preview }>();
  const [failed, setFailed] = useState<number>();
  const refreshed = useRef<number | undefined>(undefined);
  const failedGeneration = useRef<number | undefined>(undefined);
  const ready = !preview || (shown?.generation === generation && failed !== generation);
  const previous = useRef({ generation, had: !!preview });
  const [playing, setPlaying] = useState(() => !!preview && !selection.length && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  const [error, setError] = useState<{ message: string; retry: boolean }>();
  const settled = useRef(-1);
  const footage = spec?.slots.some(s => s.kind === "video" && s.media);
  const markers = useMemo(() => {
    const list = [
      ...(spec?.markers ?? []),
      ...project.shots.map((s, i) => ({ id: `shot.${i}`, t: s.startMs, label: s.label })),
    ].filter(m => m.t <= duration).sort((a, b) => a.t - b.t);
    const merged = new Map<number, string[]>();
    for (const m of list) merged.set(m.t, [...(merged.get(m.t) ?? []), m.label]);
    return [...merged];
  }, [spec, project.shots, duration]);

  function show(ms: number) {
    playhead.current = ms;
    setTime(ms); onTime(ms);
  }
  function videoTime(ms: number) {
    const frame = 1000 / source.fps;
    const boundary = Math.abs(ms / frame - Math.round(ms / frame)) < 0.00001;
    const inset = boundary && ms && !Number.isInteger(frame) ? Math.min(2, frame / 4) : 0;
    return Math.max(0, Math.min(ms + inset, source.durationMs - Math.min(2, frame / 4))) / 1000;
  }
  useImperativeHandle(jump, () => ms => { seek(ms); setPane("component"); });
  function seek(ms: number) {
    setPlaying(false);
    setTrying(false);
    const at = Math.min(duration, Math.max(0, ms));
    if (video.current) video.current.currentTime = videoTime(at);
    show(at);
  }
  function fail(message: string, retry = false) {
    setPlaying(false);
    setError({ message, retry });
  }
  async function failedFrame(message: string) {
    if (failedGeneration.current === generation) return;
    failedGeneration.current = generation;
    setPlaying(false);
    setFailed(generation);
    if (refreshed.current !== generation) {
      // Request fresh URLs once. A failed refresh already has a project alert.
      refreshed.current = await refresh(generation);
      return;
    }
    fail(`Component couldn’t load. ${message}`);
  }
  // Done goes away with the line it is in, so the focus goes back to the switch.
  function done() { setTrying(false); toTry.current?.focus(); }
  function view(value: string) {
    setPane(value);
    if (value === "reference") setTrying(false);
  }
  function choose(ids: string[]) { setPlaying(false); select(ids); }
  function tryIt() {
    if (!trying) {
      setPlaying(false); setPane("component");
      if (selection.length) select([]);
    }
    setTrying(!trying);
  }

  useEffect(() => {
    const el = video.current!;
    if (playhead.current > duration) seek(duration);
    else el.currentTime = videoTime(playhead.current);
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const pause = () => { setStill(!!reduced?.matches); if (reduced?.matches) setPlaying(false); };
    reduced?.addEventListener?.("change", pause);
    return () => reduced?.removeEventListener?.("change", pause);
  }, [playhead, duration]);
  useEffect(() => {
    if (selection.length) { setPlaying(false); setPane("component"); setTrying(false); }
  }, [selection]);
  const gone = !preview;
  useLayoutEffect(() => { setTrying(false); }, [revision, gone]);
  useEffect(() => { if (running) setTrying(false); }, [running]);

  useEffect(() => {
    if (previous.current.generation !== generation) {
      // The first component plays by itself, and a newer one goes on playing. While a part is selected it stands still.
      const first = !previous.current.had && !!preview && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      setPlaying(now => !selection.length && (now || first));
    }
    previous.current = { generation, had: !!preview };
    setError(undefined);
    settled.current = -1;
  }, [generation]);
  useEffect(() => {
    if (!playing || !ready || error) return;
    const el = video.current!;
    let active = true, frame = 0;
    function advance(ms: number) {
      if (ms < duration) { show(ms); return; }
      if (!loop) { seek(duration); return; }
      el.currentTime = 0;
      show(0);
      if (!footage && duration <= source.durationMs && el.paused) void el.play().catch(blocked);
    }
    function blocked() {
      if (active) fail("The reference couldn’t play. Check the video and press play again.", true);
    }
    if (playhead.current >= duration) { el.currentTime = 0; show(0); }
    // Footage inside the component needs a completed seek before the next
    // move. Sending seeks continuously would starve its decoder.
    if (footage || duration > source.durationMs) {
      let last = performance.now();
      function step(now: number) {
        if (!el.seeking && el.readyState >= 2 && (!preview || settled.current === Math.min(playhead.current, preview.spec.durationMs))) {
          const delta = (now - last) * speed;
          if (delta >= 1000 / source.fps) {
            const next = playhead.current + Math.min(delta, 250);
            if (playhead.current < source.durationMs) el.currentTime = videoTime(next);
            advance(next);
            last = now;
          }
        }
        frame = requestAnimationFrame(step);
      }
      frame = requestAnimationFrame(step);
      return () => cancelAnimationFrame(frame);
    }
    // Use presentation timestamps where possible so a buffering reference
    // never leaves the component running ahead of the visible frame.
    el.playbackRate = speed;
    const presented = typeof el.requestVideoFrameCallback === "function";
    function onFrame(_: number, info: VideoFrameCallbackMetadata) {
      if (!active) return;
      advance(info.mediaTime * 1000);
      frame = el.requestVideoFrameCallback(onFrame);
    }
    const end = () => advance(duration);
    function tick() {
      advance(el.currentTime * 1000);
      frame = requestAnimationFrame(tick);
    }
    el.addEventListener("ended", end);
    if (presented) frame = el.requestVideoFrameCallback(onFrame);
    else frame = requestAnimationFrame(tick);
    void el.play().catch(blocked);
    return () => {
      active = false;
      el.removeEventListener("ended", end);
      if (presented) el.cancelVideoFrameCallback(frame);
      else cancelAnimationFrame(frame);
      el.pause();
      el.currentTime = videoTime(playhead.current);
    };
  }, [playing, ready, error, speed, loop, preview, duration, footage, playhead, source.fps]);

  const step = (direction: number) => seek((Math.round(t * source.fps / 1000) + direction) * 1000 / source.fps);
  const frames = preview ? [
    ...(shown && shown.generation !== generation ? [shown] : []), { generation, preview },
  ] : [];
  return <section aria-label="Compare motion" className="flex min-w-0 flex-1 flex-col">
    <div className="studio-labels mb-2 flex min-h-11 shrink-0 items-center justify-between whitespace-nowrap md:h-11 md:grid md:grid-cols-2 md:gap-stack">
      <div className="shrink-0 md:hidden [&_span]:sr-only [&_button]:min-h-11 [&_button]:px-1.5">
        <Segments id="compare" label="View" value={pane} options={[{ value: "reference", label: "Reference" }, { value: "component", label: "Component" }]} onCommit={view} />
      </div>
      <div className="hidden h-11 items-center justify-between text-sm text-muted-foreground md:flex">
        Reference <span className="tabular-nums">{source.width} × {source.height} · {source.fps} fps</span>
      </div>
      <div className="@container flex min-w-0 flex-1 items-center justify-end text-sm md:justify-between">
        <span className="shrink-0 max-md:sr-only">Component</span>
        <div className="flex min-w-0 items-center gap-1">
          {preview && <Button ref={toTry} size="lg" variant="quiet" icon={Hand} pressed={trying} onClick={tryIt}
            className={`shrink-0 px-2 text-xs ring-1 ring-inset ring-white/25 max-md:[&_svg]:hidden ${trying ? "bg-transparent text-white ring-2 ring-white actionable:hover:bg-gray-800 actionable:hover:text-white" : ""}`}>Try it</Button>}
          {score}
        </div>
      </div>
    </div>
    <div className="relative grid min-h-32 flex-1 grid-cols-1 gap-stack md:grid-cols-2">
      <figure className={`studio-pane rounded-card border border-foreground/15 bg-surface md:grid ${pane === "reference" ? "grid" : "hidden"}`}>
        <video ref={video} src={appPath(source.url)} muted playsInline preload="auto" aria-label="Reference video"
          className="w-full object-contain" style={fit(source.width, source.height)}
          onError={() => fail("The reference couldn’t load. Try another video.")} />
      </figure>
      <figure className={`studio-pane rounded-card border border-foreground/15 bg-surface md:grid ${pane === "component" ? "grid" : "hidden"}`}>
        <div className="relative grid w-full place-items-center" style={fit(spec?.width ?? source.width, spec?.height ?? source.height)}>
          {frames.map(f => <ResultFrame key={f.generation} preview={f.preview} time={Math.min(t, f.preview.spec.durationMs)}
            capture={active => pin(active ? f : undefined)} hidden={trying}
            inactive={f.generation !== generation} pending={!!shown && f.generation !== shown.generation}
            selection={selection} select={choose} move={failed === generation ? undefined : move} pause={() => setPlaying(false)}
            ready={value => { if (!value && shown?.generation === generation) setShown(undefined); }}
            settled={at => {
              if (failedGeneration.current === generation) return;
              settled.current = at;
              if (shown?.generation !== generation) {
                setShown(f); setFailed(undefined);
              }
            }} fail={failedFrame} />)}
          {trying && preview && <TryFrame key={`${generation}.${plays}`} preview={preview} />}
          {!preview && <p className="p-panel text-center text-sm2 text-muted-foreground">Your component will appear here.</p>}
        </div>
      </figure>
      {notice}
    </div>
    {trying && preview && <div className="flex shrink-0 items-center gap-2 pt-float">
      <p role="status" className="min-w-0 flex-1 text-sm text-muted-foreground">
        {interactionsLine(preview, still)}
      </p>
      <Button size="lg" variant="quiet" icon={RotateCcw} className="shrink-0 px-3 text-sm" onClick={() => setPlays(plays + 1)}><span className="max-md:sr-only">{still ? "Reset" : "Replay"}</span></Button>
      <Button size="lg" variant="secondary" className="shrink-0 px-3 text-sm" onClick={done}>Done</Button>
    </div>}
    <div className="relative mx-[22px] shrink-0">
      {!!markers.length && <div className="studio-markers -mx-[22px] flex h-11 overflow-x-auto">
        {markers.map(([ms, labels], i) => <div key={ms} className="flex min-w-11 justify-end" style={{
          flexBasis: `calc((100% - 44px) * ${(ms - (markers[i - 1]?.[0] ?? 0)) / duration} + ${i ? 0 : 44}px)`,
        }}>
          <IconButton label={`${labels.join(" · ")} · ${seconds(ms)} s`} size="lg" className="[&_svg]:size-3" icon={Diamond} onClick={() => seek(ms)} />
        </div>)}
      </div>}
      <div className="studio-scrub relative h-11">
        <div className="pointer-events-none absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-control bg-white/15">
          {range && <div aria-hidden className="absolute -inset-y-1 rounded-control bg-foreground/20"
            style={{ left: `${100 * range.start / duration}%`, width: `${100 * (range.end - range.start) / duration}%` }} />}
          <div className="h-full rounded-control bg-foreground" style={{ width: `${100 * t / duration}%` }} />
        </div>
        <input className={`studio-range absolute -inset-x-2 bottom-0 h-full w-[calc(100%+1rem)] cursor-pointer appearance-none bg-transparent ${focusRing}`}
          type="range" min={0} max={duration} step="any" value={t} aria-label="Playhead" aria-valuetext={`${seconds(t)} seconds`}
          onChange={e => seek(e.target.valueAsNumber)}
          onKeyDown={e => {
            if (e.key === "ArrowRight" || e.key === "ArrowLeft") { e.preventDefault(); step(e.key === "ArrowRight" ? 1 : -1); }
          }} />
      </div>
    </div>
    <div className="flex shrink-0 items-center justify-between md:grid md:grid-cols-3">
      <span className="text-xs tabular-nums sm:hidden">{(t / 1000).toFixed(1)} / {(duration / 1000).toFixed(1)} s</span>
      <span className="hidden text-sm tabular-nums sm:inline">{seconds(t)}<span className="text-muted-foreground"> / {seconds(duration)} s</span></span>
      <div className="flex items-center justify-self-center">
        <IconButton size="lg" icon={StepBack} label="Previous frame" onClick={() => step(-1)} />
        <IconButton size="lg" variant="primary" icon={playing && ready ? Pause : Play} label={playing && ready ? "Pause" : "Play"}
          disabled={!ready || (!!error && !error.retry)} onClick={() => { setError(undefined); setTrying(false); setPlaying(!playing); }} />
        <IconButton size="lg" icon={StepForward} label="Next frame" onClick={() => step(1)} />
      </div>
      <div className="flex items-center justify-self-end gap-1 sm:gap-2">
        <IconButton size="lg" icon={Repeat} label="Loop" pressed={loop} onClick={() => { setTrying(false); setLoop(!loop); }} />
        <label className="relative">
          <select aria-label="Playback speed" className={`h-11 w-16 appearance-none rounded-control bg-surface pl-2 text-xs ring-1 ring-inset ring-white/10 sm:w-18 sm:pl-3 sm:text-sm ${focusRing}`} value={speed} onChange={e => { setTrying(false); setSpeed(Number(e.target.value)); }}>
            {[0.25, 0.5, 1, 1.5, 2].map(n => <option key={n} value={n}>{n}×</option>)}
          </select>
          <ChevronDown aria-hidden className="pointer-events-none absolute right-2 top-1/2 size-3 -translate-y-1/2" />
        </label>
      </div>
    </div>
    {error && <p className="text-sm text-destructive" role="alert">{error.message} Reopen the project if this continues.</p>}
  </section>;
}
