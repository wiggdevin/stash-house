"use client";
/** Inspector for the selected segment, text overlay, or (nothing selected) the clip settings. Edits go through the controller. */
import { CLIP_LIMITS, clipSourceKey, type ClipSource, type ClipTimeline } from "@stash/schema";
import { ArrowLeft, ArrowRight, Copy, Trash2, Volume2, VolumeX } from "lucide-react";
import type { ClipController } from "./controller";
import type { Selection } from "./Timeline";
import * as E from "./timeline-edit";
import { IconButton, NumberField, Section, Segmented, focusRing } from "./ui";

const FPS = CLIP_LIMITS.fps.map((f) => ({ value: f, label: `${f} fps` }));

export function Inspector({
  c,
  timeline: t,
  sources,
  problems,
  selection,
  onSelect,
}: {
  c: ClipController;
  timeline: ClipTimeline;
  sources: Record<string, ClipSource>;
  problems: Map<string, string>;
  selection: Selection;
  onSelect: (s: Selection) => void;
}) {
  const seg = selection?.kind === "segment" ? t.segments.find((s) => s.id === selection.id) : undefined;
  const ov = selection?.kind === "overlay" ? t.overlays.find((o) => o.id === selection.id) : undefined;

  if (seg) {
    const i = t.segments.indexOf(seg);
    const src = sources[clipSourceKey(seg)];
    const problem = problems.get(clipSourceKey(seg));
    const video = src?.kind === "video";
    return (
      <Section
        title={`Segment ${i + 1}`}
        action={
          <div className="flex items-center">
            <IconButton label="Move earlier" data-testid="clip-seg-earlier" disabled={i === 0} onClick={() => c.edit((x) => x && E.moveSegment(x, seg.id, -1))}>
              <ArrowLeft className="size-4" aria-hidden />
            </IconButton>
            <IconButton label="Move later" data-testid="clip-seg-later" disabled={i === t.segments.length - 1} onClick={() => c.edit((x) => x && E.moveSegment(x, seg.id, 1))}>
              <ArrowRight className="size-4" aria-hidden />
            </IconButton>
            <IconButton label="Duplicate segment" data-testid="clip-seg-duplicate" onClick={() => c.edit((x) => x && E.duplicateSegment(x, seg.id))}>
              <Copy className="size-4" aria-hidden />
            </IconButton>
            <IconButton
              label="Remove segment"
              data-testid="clip-seg-remove"
              disabled={t.segments.length <= 1}
              onClick={() => c.edit((x) => x && E.removeSegment(x, seg.id)) && onSelect(null)}
            >
              <Trash2 className="size-4" aria-hidden />
            </IconButton>
          </div>
        }
      >
        <p className="truncate text-sm text-white" data-testid="clip-seg-title">
          {src?.title ?? "Missing source"}
          <span className="ml-1.5 text-xs text-gray-500">{src ? (video ? `video${src.durationS ? ` · ${src.durationS.toFixed(1)}s` : ""}` : "image") : ""}</span>
        </p>
        {problem ? (
          <p role="alert" className="text-xs text-destructive" data-testid="clip-seg-problem">
            {problem}
          </p>
        ) : null}
        <div className="flex gap-2">
          <NumberField
            label="Length"
            unit="s"
            value={seg.durationS}
            min={0.2}
            max={CLIP_LIMITS.maxDurationS}
            testId="clip-seg-duration"
            onCommit={(v) => c.edit((x) => x && E.updateSegment(x, seg.id, { durationS: v }))}
          />
          {video ? (
            <NumberField label="Start in video" unit="s" value={seg.inS} min={0} max={src?.durationS ?? undefined} testId="clip-seg-in" onCommit={(v) => c.edit((x) => x && E.updateSegment(x, seg.id, { inS: v }))} />
          ) : null}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Segmented
            label="Fit"
            testId="clip-seg-fit"
            value={seg.fit}
            options={[
              { value: "cover", label: "Fill" },
              { value: "contain", label: "Fit" },
            ]}
            onChange={(fit) => c.edit((x) => x && E.updateSegment(x, seg.id, { fit }))}
          />
          {i > 0 ? (
            <Segmented
              label="Transition in"
              testId="clip-seg-transition"
              value={seg.transition}
              options={[
                { value: "cut", label: "Cut" },
                { value: "fade", label: "Crossfade" },
              ]}
              onChange={(transition) => c.edit((x) => x && E.updateSegment(x, seg.id, { transition }))}
            />
          ) : null}
          {video ? (
            <IconButton
              label={seg.muted ? "Turn sound on" : "Mute sound"}
              aria-pressed={!seg.muted}
              data-testid="clip-seg-sound"
              onClick={() => c.edit((x) => x && E.updateSegment(x, seg.id, { muted: !seg.muted }))}
            >
              {seg.muted ? <VolumeX className="size-4" aria-hidden /> : <Volume2 className="size-4" aria-hidden />}
            </IconButton>
          ) : null}
        </div>
      </Section>
    );
  }

  if (ov) {
    return (
      <Section
        title="Text"
        action={
          <IconButton label="Remove text" data-testid="clip-ov-remove" onClick={() => c.edit((x) => x && E.removeOverlay(x, ov.id)) && onSelect(null)}>
            <Trash2 className="size-4" aria-hidden />
          </IconButton>
        }
      >
        <label className="flex flex-col gap-1 text-xs text-gray-400">
          <span>Words</span>
          <textarea
            key={ov.id + ov.text}
            defaultValue={ov.text}
            rows={2}
            maxLength={300}
            aria-label="Words"
            data-testid="clip-ov-text"
            className={`resize-none rounded-[10px] bg-white/[0.06] px-2.5 py-1.5 text-sm text-white outline-none focus:ring-1 focus:ring-white/40`}
            onBlur={(e) => {
              const v = e.currentTarget.value.trim();
              if (v && v !== ov.text) c.edit((x) => x && E.updateOverlay(x, ov.id, { text: v }));
            }}
          />
        </label>
        <div className="flex gap-2">
          <NumberField label="From" unit="s" value={ov.startS} min={0} testId="clip-ov-start" onCommit={(v) => c.edit((x) => x && E.updateOverlay(x, ov.id, { startS: v }))} />
          <NumberField label="To" unit="s" value={ov.endS} min={0} testId="clip-ov-end" onCommit={(v) => c.edit((x) => x && E.updateOverlay(x, ov.id, { endS: v }))} />
          <NumberField label="Size" unit="px" step={1} value={ov.fontSize} min={8} max={400} testId="clip-ov-size" onCommit={(v) => c.edit((x) => x && E.updateOverlay(x, ov.id, { fontSize: v }))} />
        </div>
        <div className="flex items-center justify-between gap-2">
          <Segmented
            label="Position"
            testId="clip-ov-position"
            value={ov.position}
            options={[
              { value: "top", label: "Top" },
              { value: "center", label: "Middle" },
              { value: "bottom", label: "Bottom" },
            ]}
            onChange={(position) => c.edit((x) => x && E.updateOverlay(x, ov.id, { position }))}
          />
          <label className={`relative size-7 shrink-0 overflow-hidden rounded-full shadow-[inset_0_0_0_1px_rgba(255,255,255,.2)] ${focusRing}`} style={{ background: ov.color }}>
            <span className="sr-only">Text colour</span>
            <input
              type="color"
              aria-label="Text colour"
              data-testid="clip-ov-color"
              value={ov.color}
              className="absolute inset-0 cursor-pointer opacity-0"
              onChange={(e) => {
                const color = e.currentTarget.value.toLowerCase();
                c.edit((x) => x && E.updateOverlay(x, ov.id, { color }), { merge: `ov-color-${ov.id}` });
              }}
            />
          </label>
        </div>
      </Section>
    );
  }

  return (
    <Section title="Clip">
      <div className="flex items-center justify-between gap-2">
        <Segmented label="Frame rate" testId="clip-fps" value={t.fps} options={FPS} onChange={(fps) => c.edit((x) => x && E.setClipSettings(x, { fps }))} />
        <label className={`relative size-7 shrink-0 overflow-hidden rounded-full shadow-[inset_0_0_0_1px_rgba(255,255,255,.2)] ${focusRing}`} style={{ background: t.background }}>
          <span className="sr-only">Background colour</span>
          <input
            type="color"
            aria-label="Background colour"
            data-testid="clip-background"
            value={t.background}
            className="absolute inset-0 cursor-pointer opacity-0"
            onChange={(e) => {
              const background = e.currentTarget.value.toLowerCase();
              c.edit((x) => x && E.setClipSettings(x, { background }), { merge: "background" });
            }}
          />
        </label>
      </div>
      <p className="text-xs text-gray-500">
        {t.width}×{t.height} · {t.segments.length} segment{t.segments.length === 1 ? "" : "s"} · select a block to edit it.
      </p>
    </Section>
  );
}
