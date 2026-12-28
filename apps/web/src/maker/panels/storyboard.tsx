"use client";
import { SHOT_DEFAULTS, STORYBOARD_LIMITS, mediaUrl } from "@stash/schema";
import { Copy, FileText, Film, Plus } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { FootBar } from "@/maker-canvas/panel-slot";
import { Button, Field, IconButton, Row } from "@/ui";
import { ActionMenu, FOOT, Group, Notes, SelectField } from "../brand/ui";
import { useResizeWidth } from "../clip/ui";
import { makeActionsApi } from "../make-actions-api";
import { storyboardIntents, type StoryboardIntentCtx } from "../storyboard/intents";
import { CAMERA_OPTIONS, SHOT_TYPE_OPTIONS } from "../storyboard/labels";
import { boardLayout, formatS, readShots, shotAt, shotSeekS, sumDurations, type Shot } from "../storyboard/model";
import { PlayerView, ScrubBar, usePlayhead } from "../storyboard/Player";
import { setBoardView, useBoard, useBoardView } from "../storyboard/store";
import { Strip } from "../storyboard/Strip";
import type { MakerPanel, MakerPanelProps } from "../types";
import { ExportStatus, MakePanelShell, postMakeExport } from "./shared";

function Board({ doc, frame, makeId }: MakerPanelProps & { makeId: string }) {
  const { shots, kids } = useBoard(doc, makeId), layout = boardLayout(shots), view = useBoardView(makeId);
  const [status, setStatus] = useState<{ text: string; url?: string; error?: boolean } | null>(null);
  const [animaticUrl, setAnimaticUrl] = useState<string | null>(null), [busy, setBusy] = useState<"png" | "pdf" | "mp4" | null>(null);
  const animaticVersion = useRef(0), wrap = useRef<HTMLDivElement>(null), wasPlaying = useRef(false), width = useResizeWidth(wrap, 232);

  const current = shots.find((s) => s.id === view.current) ?? shots.find((s) => s.id === frame.id) ?? shots[0] ?? null, index = current ? shots.indexOf(current) : -1;
  useEffect(() => setBoardView(makeId, { current: frame.id }), [makeId, frame.id]);
  useEffect(() => () => setBoardView(makeId, { playing: false, playingId: null }), [makeId]);
  useEffect(() => {
    let live = true; const v = animaticVersion.current;
    void makeActionsApi.get(makeId).then((make) => {
      if (!live || animaticVersion.current !== v) return;
      const out = make?.outputs.findLast((o) => o.kind === "mp4" && o.media.root === "store" && o.media.path.startsWith(`makes/${makeId}/animatic/animatic-`));
      if (out) setAnimaticUrl(mediaUrl(out.media));
    }).catch(() => undefined);
    return () => { live = false; };
  }, [makeId]);

  const playhead = usePlayhead(layout.totalS), { time, playing, seek } = playhead, currentId = current?.id ?? null;
  const shotUnder = (t: number) => shots[Math.max(0, shotAt(layout, t).index)]?.id ?? null;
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
    const before = new Set(shots.map((s) => s.id)), r = storyboardIntents["storyboard.addShot"]({ afterId: current.id, mode }, ctx);
    report(r);
    if (!r.ok) return;
    const next = readShots(doc, makeId), at = next.findIndex((s) => !before.has(s.id));
    if (at >= 0) { setBoardView(makeId, { current: next[at]!.id }); seek(shotSeekS(boardLayout(next), at)!); }
  };
  const runExport = async (kind: "png" | "pdf" | "mp4") => {
    if (kind === "mp4") playhead.pause();
    setBusy(kind); setStatus({ text: kind === "mp4" ? "Rendering the animatic…" : "Rendering the contact sheet…" });
    const r = kind === "mp4" ? await storyboardIntents["storyboard.exportAnimatic"]({}, ctx) : await storyboardIntents["storyboard.exportSheet"]({ format: kind, scale: 1 }, ctx);
    if (!r.ok) setStatus({ text: r.reason, error: true });
    setBusy(null);
  };
  const full = shots.length >= STORYBOARD_LIMITS.maxShots, tooLong = (s: number) => sumDurations(shots) + s > STORYBOARD_LIMITS.maxDurationS + 1e-9;

  return (
    <div ref={wrap} data-testid="sb-board" data-shots={shots.length}>
      {shots.length ? (
        <>
          <div className="pt-1"><PlayerView shots={shots} kids={kids} layout={layout} time={time} width={width} playhead={playhead} /></div>
          <Group label={`${shots.length} ${shots.length === 1 ? "shot" : "shots"} · ${formatS(layout.totalS)}`}>
            <Strip shots={shots} kids={kids} current={current?.id ?? null} playingId={playing ? shotUnder(time) : null} onSelect={select} onReorder={(order) => { playhead.pause(); report(storyboardIntents["storyboard.reorder"]({ order }, ctx)); }} />
            <div className="mt-2"><ScrubBar shots={shots} layout={layout} time={time} current={current?.id ?? null} onSeek={(t) => { seek(t); if (!playing) setBoardView(makeId, { current: shotUnder(t) }); }} /></div>
            <div className="mt-2 flex items-center gap-2">
              <Button size="sm" variant="secondary" icon={Plus} data-testid="sb-add" disabled={!current || full || tooLong(SHOT_DEFAULTS.shotDurationS)} onClick={() => add("blank")}>Add shot</Button>
              <IconButton icon={Copy} label="Duplicate" data-testid="sb-duplicate" disabled={!current || full || tooLong(current?.durationS ?? 0)} onClick={() => add("duplicate")} />
            </div>
          </Group>
          {current && <ShotFields key={current.id} shot={current} index={index} onEdit={(patch) => report(storyboardIntents["storyboard.setShot"]({ frameId: current.id, patch }, ctx))} />}
          <FootBar doc={doc} {...FOOT}>
            <Button size="sm" data-testid="sb-export-sheet" busy={busy === "png" || undefined} disabled={!!busy && busy !== "png"} onClick={() => void runExport("png")}>Export contact sheet</Button>
            <ActionMenu testId="sb-more" label="More exports">
              <Row data-testid="sb-export-pdf" aria-label="Export contact sheet as PDF" aria-busy={busy === "pdf" || undefined} disabled={!!busy} onClick={() => void runExport("pdf")}><FileText aria-hidden className="size-4 shrink-0" />Contact sheet as PDF</Row>
              <Row data-testid="sb-export-animatic" aria-busy={busy === "mp4" || undefined} disabled={!!busy} onClick={() => void runExport("mp4")}><Film aria-hidden className="size-4 shrink-0" />{busy === "mp4" ? "Rendering…" : "Export MP4"}</Row>
            </ActionMenu>
            {animaticUrl && <Button size="sm" variant="secondary" href={animaticUrl} target="_blank" rel="noreferrer" data-testid="sb-animatic-link" className="w-full">Open animatic</Button>}
            <ExportStatus status={status} testId="sb-status" linkTestId="sb-sheet-link" />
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
  return (
    <Group label={`Shot ${index + 1}`}>
      <div className="grid gap-stack">
        <Field as="textarea" label="Caption" data-testid="sb-caption" rows={2} maxLength={300} value={caption} placeholder="What happens in this shot" onChange={(e) => setCaption(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); commit(); } }} className="resize-none" />
        <div className="grid grid-cols-2 gap-2">
          <SelectField testId="sb-type" label="Shot" value={shot.shotType} options={SHOT_TYPE_OPTIONS} onChange={(shotType) => onEdit({ shotType })} />
          <SelectField testId="sb-camera" label="Camera" value={shot.shotCamera} options={CAMERA_OPTIONS} onChange={(shotCamera) => onEdit({ shotCamera })} />
        </div>
        <label className="flex min-h-control-sm items-center justify-between gap-stack text-sm max-sm:min-h-11 pointer-coarse:min-h-11">
          <span className="text-muted-foreground">Length</span>
          <span className="flex min-w-0 items-center gap-2">
            <input type="range" data-testid="sb-duration" aria-label="Shot length in seconds" min={0.5} max={15} step={0.5} value={shot.durationS} onChange={(e) => onEdit({ shotDurationS: Number(e.target.value) })} className="h-6 w-28 min-w-0 cursor-pointer accent-white max-sm:h-11 pointer-coarse:h-11" />
            <output className="w-12 text-right tabular-nums">{formatS(shot.durationS)}</output>
          </span>
        </label>
        <div className="flex min-h-control-sm items-center justify-between gap-stack text-sm max-sm:min-h-11 pointer-coarse:min-h-11">
          <span className="text-muted-foreground">Transition in</span>
          {index === 0 ? <span className="text-xs text-muted-foreground" data-testid="sb-transition-first">First shot cuts in</span> : (
            <div role="radiogroup" aria-label="Transition into this shot" data-testid="sb-transition" className="flex gap-1">
              {(["cut", "fade"] as const).map((t) => <Button key={t} role="radio" size="sm" variant={shot.transition === t ? "primary" : "secondary"} aria-checked={shot.transition === t} data-testid={`sb-transition-${t}`} onClick={() => onEdit({ shotTransition: t })}>{t === "cut" ? "Cut" : "Fade"}</Button>)}
            </div>
          )}
        </div>
      </div>
    </Group>
  );
}

export const Panel: MakerPanel = (props) => (
  <MakePanelShell key={props.frame.makeId ?? props.frame.id} props={props} testId="maker-panel-storyboard" title="Storyboard" prefix="sb" fallback="This board could not start." starting="Starting the board…">
    {(makeId) => <Board {...props} makeId={makeId} />}
  </MakePanelShell>
);
