"use client";
import { SHOT_DEFAULTS, STORYBOARD_LIMITS, mediaUrl } from "@stash/schema";
import { Copy, Plus } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { PANEL_BUTTON } from "@/genui/lib/panel-ui";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { FootBar } from "@/maker-canvas/panel-slot";
import { Group, Notes } from "../brand/ui";
import { makeActionsApi } from "../make-actions-api";
import { storyboardIntents, type StoryboardIntentCtx } from "../storyboard/intents";
import { CAMERA_OPTIONS, SHOT_TYPE_OPTIONS } from "../storyboard/labels";
import { boardLayout, formatS, readShots, shotAt, shotSeekS, sumDurations, type Shot } from "../storyboard/model";
import { PlayerView, ScrubBar, usePlayhead } from "../storyboard/Player";
import { setBoardView, useBoard, useBoardView } from "../storyboard/store";
import { Strip } from "../storyboard/Strip";
import type { MakerPanel, MakerPanelProps } from "../types";
import { ExportStatus, MakePanelShell, postMakeExport } from "./shared";

const SECONDARY = "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-full border border-[#2f2f2f] px-3 text-xs font-medium text-[#d4d4d4] transition-colors duration-150 hover:bg-white/[.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 disabled:cursor-not-allowed disabled:opacity-40 max-sm:min-h-11";

function Board({ doc, frame, makeId }: MakerPanelProps & { makeId: string }) {
  const { shots, kids } = useBoard(doc, makeId);
  const layout = boardLayout(shots);
  const view = useBoardView(makeId);
  const [status, setStatus] = useState<{ text: string; url?: string; error?: boolean } | null>(null);
  const [animaticUrl, setAnimaticUrl] = useState<string | null>(null);
  const animaticVersion = useRef(0);
  const [busy, setBusy] = useState<"png" | "pdf" | "mp4" | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(232);
  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(([e]) => setWidth(Math.round(e!.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const current = shots.find((s) => s.id === view.current) ?? shots.find((s) => s.id === frame.id) ?? shots[0] ?? null;
  const index = current ? shots.indexOf(current) : -1;
  useEffect(() => setBoardView(makeId, { current: frame.id }), [makeId, frame.id]);
  useEffect(() => () => setBoardView(makeId, { playing: false, playingId: null }), [makeId]);
  useEffect(() => {
    let live = true;
    const v = animaticVersion.current;
    void makeActionsApi.get(makeId).then((make) => {
      if (!live || animaticVersion.current !== v) return;
      const out = make?.outputs.findLast((o) => o.kind === "mp4" && o.media.root === "store" && o.media.path.startsWith(`makes/${makeId}/animatic/animatic-`));
      if (out) setAnimaticUrl(mediaUrl(out.media));
    }).catch(() => undefined);
    return () => { live = false; };
  }, [makeId]);

  const playhead = usePlayhead(layout.totalS);
  const { time, playing, seek } = playhead;
  const shotUnder = (t: number) => shots[Math.max(0, shotAt(layout, t).index)]?.id ?? null;
  const wasPlaying = useRef(false);
  const currentId = current?.id ?? null;
  useEffect(() => {
    const at = shotUnder(time);
    if (playing) { wasPlaying.current = true; return setBoardView(makeId, { playing: true, playingId: at }); }
    if (wasPlaying.current) { wasPlaying.current = false; return setBoardView(makeId, { playing: false, playingId: null, current: at }); }
    setBoardView(makeId, { playing: false, playingId: null });
    const to = shotSeekS(layout, shots.findIndex((s) => s.id === currentId));
    if (to !== null && at !== currentId) seek(to);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  const ctx: StoryboardIntentCtx = {
    doc, makeId,
    exportSheet: async (format, scale) => { const r = await postMakeExport(makeId, "storyboard/sheet", "contact sheet", { format, scale }); const text = `Contact sheet ready (${format.toUpperCase()})`; setStatus({ text, url: r.url }); return text; },
    exportAnimatic: async () => { const r = await postMakeExport(makeId, "storyboard/animatic", "animatic"); const text = r.durationS !== undefined ? `Animatic ready (MP4, ${r.durationS.toFixed(1)} s)` : "Animatic ready (MP4)"; animaticVersion.current++; setAnimaticUrl(r.url); setStatus({ text }); return text; },
  };
  const report = (r: { ok: true; status: string } | { ok: false; reason: string }) => setStatus(r.ok ? { text: r.status } : { text: r.reason, error: true });
  const select = useCallback((id: string) => { setBoardView(makeId, { current: id }); const to = shotSeekS(layout, shots.findIndex((s) => s.id === id)); if (to !== null) seek(to); }, [makeId, layout, shots, seek]);
  const add = (mode: "blank" | "duplicate") => {
    if (!current) return;
    playhead.pause();
    const before = new Set(shots.map((s) => s.id));
    const r = storyboardIntents["storyboard.addShot"]({ afterId: current.id, mode }, ctx);
    report(r);
    if (!r.ok) return;
    const next = readShots(doc, makeId);
    const at = next.findIndex((s) => !before.has(s.id));
    if (at >= 0) { setBoardView(makeId, { current: next[at]!.id }); seek(shotSeekS(boardLayout(next), at)!); }
  };
  const runExport = async (kind: "png" | "pdf" | "mp4") => {
    if (kind === "mp4") playhead.pause();
    setBusy(kind); setStatus({ text: kind === "mp4" ? "Rendering the animatic…" : "Rendering the contact sheet…" });
    const r = kind === "mp4" ? await storyboardIntents["storyboard.exportAnimatic"]({}, ctx) : await storyboardIntents["storyboard.exportSheet"]({ format: kind, scale: 1 }, ctx);
    if (!r.ok) setStatus({ text: r.reason, error: true });
    setBusy(null);
  };
  const full = shots.length >= STORYBOARD_LIMITS.maxShots;
  const tooLong = (s: number) => sumDurations(shots) + s > STORYBOARD_LIMITS.maxDurationS + 1e-9;

  return (
    <div ref={wrap} data-testid="sb-board" data-shots={shots.length}>
      {shots.length ? (
        <>
          <div className="pt-1"><PlayerView shots={shots} kids={kids} layout={layout} time={time} width={width} playhead={playhead} /></div>
          <Group label={`Shots · ${shots.length} ${shots.length === 1 ? "shot" : "shots"} · ${formatS(layout.totalS)}`}>
            <Strip shots={shots} kids={kids} current={current?.id ?? null} playingId={playing ? shotUnder(time) : null} onSelect={select} onReorder={(order) => { playhead.pause(); report(storyboardIntents["storyboard.reorder"]({ order }, ctx)); }} />
            <div className="mt-2"><ScrubBar shots={shots} layout={layout} time={time} current={current?.id ?? null} onSeek={(t) => { seek(t); if (!playing) setBoardView(makeId, { current: shotUnder(t) }); }} /></div>
            <div className="mt-2 flex gap-2">
              <button type="button" data-testid="sb-add" className={SECONDARY} disabled={!current || full || tooLong(SHOT_DEFAULTS.shotDurationS)} onClick={() => add("blank")}><Plus aria-hidden className="size-3.5" /> Add shot</button>
              <button type="button" data-testid="sb-duplicate" className={SECONDARY} disabled={!current || full || tooLong(current?.durationS ?? 0)} onClick={() => add("duplicate")}><Copy aria-hidden className="size-3.5" /> Duplicate</button>
            </div>
          </Group>
          {current && <ShotFields key={current.id} shot={current} index={index} onEdit={(patch) => report(storyboardIntents["storyboard.setShot"]({ frameId: current.id, patch }, ctx))} />}
          <FootBar doc={doc} inPlace="sticky -bottom-4 -mx-4 -mb-4" className="flex flex-wrap items-center gap-2 border-t border-white/[.06] bg-[#151515] px-4 pt-3 pb-4">
            <button type="button" data-testid="sb-export-sheet" aria-busy={busy === "png" || undefined} disabled={!!busy} className={PANEL_BUTTON} onClick={() => void runExport("png")}>{busy === "png" ? "Exporting…" : "Export contact sheet"}</button>
            <button type="button" data-testid="sb-export-pdf" aria-label="Export contact sheet as PDF" disabled={!!busy} className={SECONDARY} onClick={() => void runExport("pdf")}>{busy === "pdf" ? "…" : "PDF"}</button>
            <button type="button" data-testid="sb-export-animatic" aria-busy={busy === "mp4" || undefined} disabled={!!busy} className={SECONDARY} onClick={() => void runExport("mp4")}>{busy === "mp4" ? "Rendering…" : "Export MP4"}</button>
            {animaticUrl && <ScopedAnchor href={animaticUrl} target="_blank" rel="noreferrer" data-testid="sb-animatic-link" className={SECONDARY}>Open animatic</ScopedAnchor>}
            <ExportStatus status={status} testId="sb-status" link={status?.url && <ScopedAnchor href={status.url} target="_blank" rel="noreferrer" data-testid="sb-sheet-link" className="text-[#fdfdfd] underline underline-offset-2 max-sm:inline-flex max-sm:min-h-11 max-sm:items-center max-sm:px-2">Open</ScopedAnchor>} />
          </FootBar>
        </>
      ) : <Notes testId="sb-loading" notes={["Loading the board…"]} />}
    </div>
  );
}

function ShotFields({ shot, index, onEdit }: { shot: Shot; index: number; onEdit: (patch: Record<string, unknown>) => void }) {
  const [caption, setCaption] = useState(shot.caption);
  useEffect(() => setCaption(shot.caption), [shot.caption]);
  const commit = () => caption !== shot.caption && onEdit({ shotCaption: caption });
  const select = (testId: string, label: string, value: string, options: readonly { value: string; label: string }[], key: string) => (
    <label className="flex min-h-[34px] items-center justify-between gap-3 max-sm:min-h-11">
      <span className="shrink-0 text-[14px] leading-5 text-[#d4d4d4]">{label}</span>
      <select data-testid={testId} value={value} onChange={(e) => onEdit({ [key]: e.target.value })} className="h-[30px] max-w-[190px] min-w-0 flex-1 truncate rounded-[10px] border border-[#2f2f2f] bg-[#0e0e0e] px-2 text-[14px] text-[#fdfdfd] focus:border-[#737373] focus:outline-none max-sm:h-11">
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  );
  return (
    <Group label={`Shot ${index + 1}`}>
      <label className="mb-2 block"><span className="mb-1 block text-[13px] leading-4 text-[#a3a3a3]">Caption</span>
        <textarea data-testid="sb-caption" rows={2} maxLength={300} value={caption} placeholder="What happens in this shot" onChange={(e) => setCaption(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); commit(); } }} className="w-full resize-none rounded-[10px] border border-[#2f2f2f] bg-[#0e0e0e] px-2.5 py-1.5 text-[16px] leading-[22px] text-[#fdfdfd] placeholder:text-[#737373] focus:border-[#737373] focus:outline-none" />
      </label>
      {select("sb-type", "Shot", shot.shotType, SHOT_TYPE_OPTIONS, "shotType")}
      {select("sb-camera", "Camera", shot.shotCamera, CAMERA_OPTIONS, "shotCamera")}
      <label className="flex min-h-[34px] items-center justify-between gap-3 max-sm:min-h-11">
        <span className="text-[14px] leading-5 text-[#d4d4d4]">Length</span>
        <span className="flex items-center gap-2"><input type="range" data-testid="sb-duration" aria-label="Shot length in seconds" min={0.5} max={15} step={0.5} value={shot.durationS} onChange={(e) => onEdit({ shotDurationS: Number(e.target.value) })} className="h-6 w-24 cursor-pointer accent-[#fdfdfd] max-sm:h-11" /><output className="w-10 text-right text-[13px] tabular-nums text-[#a3a3a3]">{formatS(shot.durationS)}</output></span>
      </label>
      <div className="mt-1 flex min-h-[34px] items-center justify-between gap-3 max-sm:min-h-11">
        <span className="text-[14px] leading-5 text-[#d4d4d4]">Transition in</span>
        {index === 0 ? <span className="text-[13px] text-[#737373]" data-testid="sb-transition-first">First shot cuts in</span> : (
          <div role="radiogroup" aria-label="Transition into this shot" data-testid="sb-transition" className="flex gap-1">
            {(["cut", "fade"] as const).map((t) => <button key={t} type="button" role="radio" aria-checked={shot.transition === t} data-testid={`sb-transition-${t}`} onClick={() => onEdit({ shotTransition: t })} className={cn("h-7 rounded-full px-3.5 text-[13px] leading-4 font-medium transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none max-sm:h-11 max-sm:px-4", shot.transition === t ? "bg-[#fdfdfd]/85 text-[#0e0e0e]" : "text-[#d4d4d4] hover:bg-white/[.08]")}>{t === "cut" ? "Cut" : "Fade"}</button>)}
          </div>
        )}
      </div>
    </Group>
  );
}

export const Panel: MakerPanel = (props) => (
  <MakePanelShell key={props.frame.makeId ?? props.frame.id} props={props} testId="maker-panel-storyboard" title="Storyboard" prefix="sb" fallback="This board could not start." starting="Starting the board…">
    {(makeId) => <Board {...props} makeId={makeId} />}
  </MakePanelShell>
);
