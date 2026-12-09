"use client";
import { useState } from "react";
import type { MotionItem } from "@stash/schema";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { displayUrl, formatTime } from "../shared/media";
import { Player } from "../shared/player";
import { CardShell, ChapterList, DetailShell, MetaList, PosterTile, Section, SheetShell, TextTile } from "../shared/ui";
import { VideoLikeSheet } from "../shared/video-sheet";
import { sheetDetail } from "../shared/view";

const VARIANT_LABEL = {
  "intro-film": "Intro film",
  "background-loop": "Background loop",
  "logo-animation": "Logo animation",
  "motion-graphic": "Motion graphic",
} as const;

export function MotionCard({ summary, size, inView }: CardProps) {
  if (!summary.cover && !summary.playable) {
    return (
      <CardShell summary={summary}>
        <TextTile summary={summary} size={size} label="Motion" />
      </CardShell>
    );
  }
  return (
    <CardShell summary={summary}>
      <PosterTile summary={summary} inView={inView} chip="Motion" playable="video" />
    </CardShell>
  );
}

function fmt(v: unknown): string {
  if (v === null || v === undefined) return "–";
  return typeof v === "string" ? v : JSON.stringify(v);
}

function SpecView({ spec }: { spec: NonNullable<MotionItem["payload"]["spec"]> }) {
  return (
    <Section title="Spec" testId="motion-spec">
      <MetaList
        rows={[
          ["Kind", spec.kind],
          ["Length", `${spec.lengthS} s`],
          ["Frame rate", `${spec.fps} fps`],
          ["Frame", `${spec.frame.w} × ${spec.frame.h}`],
          ["Engine", `${spec.composition.engine} · ${spec.composition.entry}`],
        ]}
      />
      {spec.timeline.length > 0 ? (
        <div className="overflow-x-auto rounded-grid bg-gray-900">
          <table data-testid="motion-timeline" className="w-full text-left font-mono text-xs">
            <thead className="text-muted-foreground">
              <tr>
                {["t", "target", "prop", "from", "to", "dur", "ease"].map((h) => (
                  <th key={h} scope="col" className="px-3 py-2 font-normal">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="text-gray-300">
              {spec.timeline.map((k, i) => (
                <tr key={i} className="border-t border-gray-800">
                  <td className="px-3 py-1.5">{k.t}</td>
                  <td className="px-3 py-1.5 text-white">{k.target}</td>
                  <td className="px-3 py-1.5">{k.prop}</td>
                  <td className="px-3 py-1.5">{fmt(k.from)}</td>
                  <td className="px-3 py-1.5">{fmt(k.to)}</td>
                  <td className="px-3 py-1.5">{k.dur}</td>
                  <td className="max-w-[16ch] truncate px-3 py-1.5">{k.ease}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {spec.params.length > 0 ? (
        <MetaList testId="motion-params" rows={spec.params.map((p) => [p.name, `${p.type}${p.default !== undefined ? ` = ${fmt(p.default)}` : ""}`])} />
      ) : null}
    </Section>
  );
}

export function MotionDetail({ item }: DetailProps<"motion">) {
  const p = item.payload;
  const src = displayUrl(p.media);
  const [loop, setLoop] = useState(p.loop || p.variant === "logo-animation");
  // Background loops play muted; everything else keeps sound behind a mute control (PRIOR-SAVEE 17).
  const [muted, setMuted] = useState(p.loop);
  return (
    <DetailShell kind="motion" title={item.title} summary={item.summary} label={`Motion · ${VARIANT_LABEL[p.variant]}`}>
      {src ? (
        <Player
          src={src}
          poster={displayUrl(p.poster ?? item.cover?.media ?? null)}
          title={item.title}
          chapters={p.chapters}
          loop={loop}
          muted={muted}
          autoPlay={p.loop}
          onLoopChange={setLoop}
          onMutedChange={setMuted}
          testIdPrefix="motion-player"
          aspect={p.width && p.height ? p.width / p.height : item.cover?.width && item.cover?.height ? item.cover.width / item.cover.height : null}
        />
      ) : (
        <>
          {p.chapters.length > 0 ? <ChapterList chapters={p.chapters} testIdPrefix="motion-chapter" /> : null}
        </>
      )}
      <MetaList
        testId="motion-meta"
        rows={[
          ["Type", VARIANT_LABEL[p.variant]],
          ["Length", p.durationS != null ? formatTime(p.durationS) : null],
          ["Size", p.width && p.height ? `${p.width} × ${p.height}` : null],
          ["Loop", p.loop ? "Muted loop" : null],
        ]}
      />
      {p.spec ? <SpecView spec={p.spec} /> : null}
    </DetailShell>
  );
}

export function MotionSheet({ item, node, screenWidth, onViewChange }: SheetProps<"motion">) {
  const p = item.payload;
  const src = displayUrl(p.media);
  if (!src) {
    const detail = sheetDetail(screenWidth);
    return (
      <SheetShell kind="motion" title={item.title} detail={detail}>
        <p className="text-xs text-muted-foreground">{VARIANT_LABEL[p.variant]}</p>
        {detail === "full" && p.spec ? (
          <p data-testid="motion-sheet-spec" className="text-xs text-gray-300">
            {p.spec.kind} · {p.spec.lengthS} s · {p.spec.fps} fps · {p.spec.timeline.length} keys
          </p>
        ) : null}
      </SheetShell>
    );
  }
  return (
    <VideoLikeSheet
      kind="motion"
      title={item.title}
      node={node}
      screenWidth={screenWidth}
      onViewChange={onViewChange}
      src={src}
      poster={displayUrl(p.poster ?? item.cover?.media ?? null)}
      chapters={p.chapters}
      durationS={p.durationS}
      defaultLoop={p.loop}
    />
  );
}
