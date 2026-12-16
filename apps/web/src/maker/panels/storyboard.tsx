"use client";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { appPath, mediaUrl } from "@stash/schema";
/**
 * Side panel for a storyboard shot frame (owner: S1; make-types spec section 2). The board reads as one thing: a player
 * of the current shot, the strip of every shot (drag a thumbnail to reorder, spring motion), a scrub bar whose segments
 * are each shot's share of the board, then + Add shot / Duplicate and the current shot's card fields. One primary
 * action: Export contact sheet. Every edit is one LOCAL transaction through the storyboard intents, so one Cmd+Z each.
 * Keyed by board, not frame: selecting another shot of the same board only moves the current shot.
 */
import { LOCAL, setFrameMake } from "@stash/doc";
import { SHOT_DEFAULTS, STORYBOARD_LIMITS } from "@stash/schema";
import { Copy, Plus } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { PANEL_BUTTON } from "@/genui/lib/panel-ui";
import { cn } from "@/lib/cn";
import { Group, Notes, PanelShell } from "../brand/ui";
import { makeActionsApi } from "../make-actions-api";
import { CAMERA_OPTIONS, SHOT_TYPE_OPTIONS } from "../storyboard/labels";
import { storyboardIntents, type StoryboardIntentCtx } from "../storyboard/intents";
import { boardLayout, formatS, readShots, shotAt, shotSeekS, sumDurations, type Shot } from "../storyboard/model";
import { PlayerView, ScrubBar, usePlayhead } from "../storyboard/Player";
import { setBoardView, useBoard, useBoardView } from "../storyboard/store";
import { Strip } from "../storyboard/Strip";
import type { MakerPanel, MakerPanelProps } from "../types";
import { FootBar } from "@/maker-canvas/panel-slot";

const SECONDARY =
  "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-full border border-[#2f2f2f] px-3 text-xs font-medium text-[#d4d4d4] transition-colors duration-150 hover:bg-white/[.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 disabled:cursor-not-allowed disabled:opacity-40 max-sm:min-h-11";

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(232);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver(([e]) => setW(Math.round(e!.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/** Sheet export through the person route; resolves to the status line. */
async function postSheet(makeId: string, format: "png" | "pdf", scale: 1 | 2): Promise<{ status: string; url: string }> {
  const res = await fetch(appPath(`/api/makes/${encodeURIComponent(makeId)}/storyboard/sheet`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ format, scale }) });
  const json: unknown = await res.json().catch(() => null);
  const o = (json && typeof json === "object" ? json : {}) as { error?: unknown; url?: unknown };
  if (!res.ok) throw new Error(typeof o.error === "string" ? o.error.slice(0, 300) : `The contact sheet did not export (HTTP ${res.status}).`);
  if (typeof o.url !== "string") throw new Error("The contact sheet did not export.");
  return { status: `Contact sheet ready (${format.toUpperCase()})`, url: o.url };
}

async function postAnimatic(makeId: string): Promise<{ status: string; url: string }> {
  const res = await fetch(appPath(`/api/makes/${encodeURIComponent(makeId)}/storyboard/animatic`), { method: "POST" });
  const json: unknown = await res.json().catch(() => null);
  const o = (json && typeof json === "object" ? json : {}) as { error?: unknown; url?: unknown; durationS?: unknown };
  if (!res.ok) throw new Error(typeof o.error === "string" ? o.error.slice(0, 300) : `The animatic did not export (HTTP ${res.status}).`);
  if (typeof o.url !== "string") throw new Error("The animatic did not export.");
  return { status: typeof o.durationS === "number" ? `Animatic ready (MP4, ${o.durationS.toFixed(1)} s)` : "Animatic ready (MP4)", url: o.url };
}

/** The make every shot carries. A storyboard frame without one gets it once (the route is idempotent). */
function useBoardMake(canvasId: string, doc: MakerPanelProps["doc"], frame: MakerPanelProps["frame"]) {
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (frame.makeId) return;
    let live = true;
    makeActionsApi
      .ensure(canvasId, frame)
      .then((make) => {
        if (live) setFrameMake(doc, frame.id, make.id, LOCAL);
      })
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : "This board could not start."));
    return () => {
      live = false;
    };
  }, [canvasId, doc, frame]);
  return { makeId: frame.makeId ?? null, error };
}

function Board({ canvasId, doc, frame, makeId }: MakerPanelProps & { makeId: string }) {
  const board = useBoard(doc, makeId);
  const { shots, kids } = board;
  const layout = boardLayout(shots);
  const view = useBoardView(makeId);
  const [status, setStatus] = useState<{ text: string; url?: string; error?: boolean } | null>(null);
  const [animaticUrl, setAnimaticUrl] = useState<string | null>(null);
  const animaticVersion = useRef(0);
  const [busy, setBusy] = useState<"png" | "pdf" | "mp4" | null>(null);
  const [wrap, width] = useWidth<HTMLDivElement>();
  const current = shots.find((s) => s.id === view.current) ?? shots.find((s) => s.id === frame.id) ?? shots[0] ?? null;
  const index = current ? shots.indexOf(current) : -1;

  // Selecting a shot on the canvas makes it the current shot.
  useEffect(() => setBoardView(makeId, { current: frame.id }), [makeId, frame.id]);
  // Playback stops with the panel: so does the amber playing mark on the canvas (audit 2026-12-15).
  useEffect(() => () => setBoardView(makeId, { playing: false, playingId: null }), [makeId]);
  useEffect(() => {
    let live = true;
    const version = animaticVersion.current;
    void makeActionsApi.get(makeId).then((make) => {
      if (!live || animaticVersion.current !== version) return;
      const output = make?.outputs.findLast((o) => o.kind === "mp4" && o.media.root === "store" && o.media.path.startsWith(`makes/${makeId}/animatic/animatic-`));
      if (output) setAnimaticUrl(mediaUrl(output.media));
    }).catch(() => undefined);
    return () => { live = false; };
  }, [makeId]);

  const playhead = usePlayhead(layout.totalS);
  const { time, playing, seek } = playhead;
  const shotUnder = (t: number) => shots[Math.max(0, shotAt(layout, t).index)]?.id ?? null;
  // One edited shot (3z WARN 9). While playing, the shot under the playhead is marked on its own and the edited shot
  // stays; a pause makes the shot it stopped on the edited one; while paused the player shows the edited shot, so a
  // selection, a reorder or a new shot moves the player to it.
  const wasPlaying = useRef(false);
  const currentId = current?.id ?? null;
  useEffect(() => {
    const at = shotUnder(time);
    if (playing) {
      wasPlaying.current = true;
      return setBoardView(makeId, { playing: true, playingId: at });
    }
    if (wasPlaying.current) {
      wasPlaying.current = false;
      return setBoardView(makeId, { playing: false, playingId: null, current: at });
    }
    setBoardView(makeId, { playing: false, playingId: null });
    const to = shotSeekS(layout, shots.findIndex((s) => s.id === currentId));
    if (to !== null && at !== currentId) seek(to);
  }); // eslint-disable-line react-hooks/exhaustive-deps -- reads this render's shots, layout and time

  const ctx: StoryboardIntentCtx = {
    doc,
    makeId,
    exportSheet: async (format, scale) => {
      const r = await postSheet(makeId, format, scale);
      setStatus({ text: r.status, url: r.url });
      return r.status;
    },
    exportAnimatic: async () => {
      const r = await postAnimatic(makeId);
      animaticVersion.current++;
      setAnimaticUrl(r.url);
      setStatus({ text: r.status });
      return r.status;
    },
  };
  const report = (r: { ok: true; status: string } | { ok: false; reason: string }) => setStatus(r.ok ? { text: r.status } : { text: r.reason, error: true });

  const select = useCallback(
    (id: string) => {
      setBoardView(makeId, { current: id });
      // Past the fade-in, so the player shows this shot, not the crossfade from the one before.
      const to = shotSeekS(layout, shots.findIndex((s) => s.id === id));
      if (to !== null) seek(to);
    },
    [makeId, layout, shots, seek],
  );

  const add = (mode: "blank" | "duplicate") => {
    if (!current) return;
    playhead.pause();
    const before = new Set(shots.map((s) => s.id));
    const r = storyboardIntents["storyboard.addShot"]({ afterId: current.id, mode }, ctx);
    report(r);
    if (r.ok) {
      // Read the board again: the hook's copy updates a render later.
      const next = readShots(doc, makeId);
      const at = next.findIndex((s) => !before.has(s.id));
      if (at < 0) return;
      setBoardView(makeId, { current: next[at]!.id });
      // The player moves to the new shot too (past its fade-in), so the clock and the panel name the same shot.
      seek(shotSeekS(boardLayout(next), at)!);
    }
  };

  const exportSheet = async (format: "png" | "pdf") => {
    setBusy(format);
    setStatus({ text: "Rendering the contact sheet…" });
    const r = await storyboardIntents["storyboard.exportSheet"]({ format, scale: 1 }, ctx);
    if (!r.ok) setStatus({ text: r.reason, error: true });
    setBusy(null);
  };

  const exportAnimatic = async () => {
    playhead.pause();
    setBusy("mp4");
    setStatus({ text: "Rendering the animatic…" });
    const r = await storyboardIntents["storyboard.exportAnimatic"]({}, ctx);
    if (!r.ok) setStatus({ text: r.reason, error: true });
    setBusy(null);
  };

  const full = shots.length >= STORYBOARD_LIMITS.maxShots;
  const tooLong = (s: number) => sumDurations(shots) + s > STORYBOARD_LIMITS.maxDurationS + 1e-9;
  const title = `${shots.length} ${shots.length === 1 ? "shot" : "shots"} · ${formatS(layout.totalS)}`;

  return (
    <div ref={wrap} data-testid="sb-board" data-shots={shots.length}>
      {shots.length ? (
        <>
          <div className="pt-1">
            <PlayerView shots={shots} kids={kids} layout={layout} time={time} width={width} playhead={playhead} />
          </div>
          <Group label={`Shots · ${title}`}>
            <Strip
              shots={shots}
              kids={kids}
              current={current?.id ?? null}
              playingId={playing ? shotUnder(time) : null}
              onSelect={select}
              onReorder={(order) => {
                playhead.pause();
                report(storyboardIntents["storyboard.reorder"]({ order }, ctx));
              }}
            />
            <div className="mt-2">
              <ScrubBar
                shots={shots}
                layout={layout}
                time={time}
                current={current?.id ?? null}
                onSeek={(t) => {
                  seek(t);
                  // A scrub while paused picks the shot under it, so the player and the fields agree.
                  if (!playing) setBoardView(makeId, { current: shotUnder(t) });
                }}
              />
            </div>
            <div className="mt-2 flex gap-2">
              <button type="button" data-testid="sb-add" className={SECONDARY} disabled={!current || full || tooLong(SHOT_DEFAULTS.shotDurationS)} onClick={() => add("blank")}>
                <Plus aria-hidden className="size-3.5" /> Add shot
              </button>
              <button type="button" data-testid="sb-duplicate" className={SECONDARY} disabled={!current || full || tooLong(current?.durationS ?? 0)} onClick={() => add("duplicate")}>
                <Copy aria-hidden className="size-3.5" /> Duplicate
              </button>
            </div>
          </Group>
          {current ? <ShotFields key={current.id} shot={current} index={index} onEdit={(patch) => report(storyboardIntents["storyboard.setShot"]({ frameId: current.id, patch }, ctx))} /> : null}
          <FootBar doc={doc} inPlace="sticky -bottom-4 -mx-4 -mb-4" className="flex flex-wrap items-center gap-2 border-t border-white/[.06] bg-[#151515] px-4 pt-3 pb-4">
            <button type="button" data-testid="sb-export-sheet" aria-busy={busy === "png" || undefined} disabled={!!busy} className={PANEL_BUTTON} onClick={() => void exportSheet("png")}>
              {busy === "png" ? "Exporting…" : "Export contact sheet"}
            </button>
            <button type="button" data-testid="sb-export-pdf" aria-label="Export contact sheet as PDF" disabled={!!busy} className={SECONDARY} onClick={() => void exportSheet("pdf")}>
              {busy === "pdf" ? "…" : "PDF"}
            </button>
            <button type="button" data-testid="sb-export-animatic" aria-busy={busy === "mp4" || undefined} disabled={!!busy} className={SECONDARY} onClick={() => void exportAnimatic()}>
              {busy === "mp4" ? "Rendering…" : "Export MP4"}
            </button>
            {animaticUrl ? <ScopedAnchor href={animaticUrl} target="_blank" rel="noreferrer" data-testid="sb-animatic-link" className={SECONDARY}>Open animatic</ScopedAnchor> : null}
            <div aria-live="polite" data-testid="sb-status" className={cn("min-h-[18px] w-full text-[13px] leading-[18px]", status?.error ? "text-[#fca5a5]" : "text-[#a3a3a3]")}>
              {status?.text}
              {status?.url ? (
                <>
                  {" · "}
                  <ScopedAnchor href={status.url} target="_blank" rel="noreferrer" data-testid="sb-sheet-link" className="text-[#fdfdfd] underline underline-offset-2 max-sm:inline-flex max-sm:min-h-11 max-sm:items-center max-sm:px-2">
                    Open
                  </ScopedAnchor>
                </>
              ) : null}
            </div>
          </FootBar>
        </>
      ) : (
        <Notes testId="sb-loading" notes={["Loading the board…"]} />
      )}
    </div>
  );
}

/** The current shot's card: caption, type, camera, duration, transition. Text commits on blur or Enter (one undo step). */
function ShotFields({ shot, index, onEdit }: { shot: Shot; index: number; onEdit: (patch: Record<string, unknown>) => void }) {
  const [caption, setCaption] = useState(shot.caption);
  useEffect(() => setCaption(shot.caption), [shot.caption]);
  const commit = () => caption !== shot.caption && onEdit({ shotCaption: caption });
  return (
    <Group label={`Shot ${index + 1}`}>
      <Field label="Caption">
        <textarea
          data-testid="sb-caption"
          rows={2}
          maxLength={300}
          value={caption}
          placeholder="What happens in this shot"
          onChange={(e) => setCaption(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              commit();
            }
          }}
          className="w-full resize-none rounded-[10px] border border-[#2f2f2f] bg-[#0e0e0e] px-2.5 py-1.5 text-[16px] leading-[22px] text-[#fdfdfd] placeholder:text-[#737373] focus:border-[#737373] focus:outline-none"
        />
      </Field>
      <Select testId="sb-type" label="Shot" value={shot.shotType} options={SHOT_TYPE_OPTIONS} onChange={(shotType) => onEdit({ shotType })} />
      <Select testId="sb-camera" label="Camera" value={shot.shotCamera} options={CAMERA_OPTIONS} onChange={(shotCamera) => onEdit({ shotCamera })} />
      <label className="flex min-h-[34px] items-center justify-between gap-3 max-sm:min-h-11">
        <span className="text-[14px] leading-5 text-[#d4d4d4]">Length</span>
        <span className="flex items-center gap-2">
          <input
            type="range"
            data-testid="sb-duration"
            aria-label="Shot length in seconds"
            min={0.5}
            max={15}
            step={0.5}
            value={shot.durationS}
            onChange={(e) => onEdit({ shotDurationS: Number(e.target.value) })}
            className="h-6 w-24 cursor-pointer accent-[#fdfdfd] max-sm:h-11"
          />
          <output className="w-10 text-right text-[13px] tabular-nums text-[#a3a3a3]">{formatS(shot.durationS)}</output>
        </span>
      </label>
      <div className="mt-1 flex min-h-[34px] items-center justify-between gap-3 max-sm:min-h-11">
        <span className="text-[14px] leading-5 text-[#d4d4d4]">Transition in</span>
        {index === 0 ? (
          <span className="text-[13px] text-[#737373]" data-testid="sb-transition-first">
            First shot cuts in
          </span>
        ) : (
          <div role="radiogroup" aria-label="Transition into this shot" data-testid="sb-transition" className="flex gap-1">
            {(["cut", "fade"] as const).map((t) => (
              <button
                key={t}
                type="button"
                role="radio"
                aria-checked={shot.transition === t}
                data-testid={`sb-transition-${t}`}
                onClick={() => onEdit({ shotTransition: t })}
                className={cn(
                  "h-7 rounded-full px-3.5 text-[13px] leading-4 font-medium transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none max-sm:h-11 max-sm:px-4",
                  shot.transition === t ? "bg-[#fdfdfd]/85 text-[#0e0e0e]" : "text-[#d4d4d4] hover:bg-white/[.08]",
                )}
              >
                {t === "cut" ? "Cut" : "Fade"}
              </button>
            ))}
          </div>
        )}
      </div>
    </Group>
  );
}

/** The inspector's select look, 44px high at ≤640px (the shared SelectField is 30px). */
function Select({ testId, label, value, options, onChange }: { testId: string; label: string; value: string; options: readonly { value: string; label: string }[]; onChange: (v: string) => void }) {
  return (
    <label className="flex min-h-[34px] items-center justify-between gap-3 max-sm:min-h-11">
      <span className="shrink-0 text-[14px] leading-5 text-[#d4d4d4]">{label}</span>
      <select
        data-testid={testId}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-[30px] max-w-[190px] min-w-0 flex-1 truncate rounded-[10px] border border-[#2f2f2f] bg-[#0e0e0e] px-2 text-[14px] text-[#fdfdfd] focus:border-[#737373] focus:outline-none max-sm:h-11"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="mb-2 block">
      <span className="mb-1 block text-[13px] leading-4 text-[#a3a3a3]">{label}</span>
      {children}
    </label>
  );
}

function StoryboardPanel(props: MakerPanelProps) {
  const [collapsed, setCollapsed] = useState(false);
  const { makeId, error } = useBoardMake(props.canvasId, props.doc, props.frame);
  return (
    <PanelShell testId="maker-panel-storyboard" title="Storyboard" subtitle={props.frame.name || undefined} collapsed={collapsed} onCollapsedChange={setCollapsed}>
      {makeId ? <Board {...props} makeId={makeId} /> : <Notes testId={error ? "sb-error" : "sb-starting"} notes={[error ?? "Starting the board…"]} tone={error ? "error" : "muted"} />}
    </PanelShell>
  );
}

/** Keyed by board, so moving between shots of one board keeps the player and strip. */
export const Panel: MakerPanel = (props) => <StoryboardPanel key={props.frame.makeId ?? props.frame.id} {...props} />;
