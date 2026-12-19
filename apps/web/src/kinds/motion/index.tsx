"use client";
import type { MotionItem } from "@stash/schema";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { Player } from "../shared/player";
import { ChapterList, DetailShell, displayUrl, fmtVal, formatTime, KindCard, MetaList, Section, sheetDetail, SheetShell } from "../shared/ui";
import { VideoLikeSheet } from "../shared/video-sheet";

const VARIANT = { "intro-film": "Intro film", "background-loop": "Background loop", "logo-animation": "Logo animation", "motion-graphic": "Motion graphic" } as const;

export const MotionCard = ({ summary, size, inView }: CardProps) =>
  <KindCard summary={summary} size={size} inView={inView} label="Motion" chip="Motion" playable="video" hasMedia={Boolean(summary.cover || summary.playable)} />;

function SpecView({ spec }: { spec: NonNullable<MotionItem["payload"]["spec"]> }) {
  return (
    <Section title="Spec" testId="motion-spec">
      <MetaList rows={[["Kind", spec.kind], ["Length", `${spec.lengthS} s`], ["Frame rate", `${spec.fps} fps`], ["Frame", `${spec.frame.w} × ${spec.frame.h}`], ["Engine", `${spec.composition.engine} · ${spec.composition.entry}`]]} />
      {spec.timeline.length > 0 && (
        <div className="overflow-x-auto rounded-grid bg-gray-900">
          <table data-testid="motion-timeline" className="w-full text-left font-mono text-xs">
            <thead className="text-muted-foreground"><tr>{["t", "target", "prop", "from", "to", "dur", "ease"].map((h) => <th key={h} scope="col" className="px-3 py-2 font-normal">{h}</th>)}</tr></thead>
            <tbody className="text-gray-300">
              {spec.timeline.map((k, i) => (
                <tr key={i} className="border-t border-gray-800">
                  <td className="px-3 py-1.5">{k.t}</td><td className="px-3 py-1.5 text-white">{k.target}</td><td className="px-3 py-1.5">{k.prop}</td>
                  <td className="px-3 py-1.5">{fmtVal(k.from)}</td><td className="px-3 py-1.5">{fmtVal(k.to)}</td><td className="px-3 py-1.5">{k.dur}</td>
                  <td className="max-w-[16ch] truncate px-3 py-1.5">{k.ease}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {spec.params.length > 0 && <MetaList testId="motion-params" rows={spec.params.map((p) => [p.name, `${p.type}${p.default !== undefined ? ` = ${fmtVal(p.default)}` : ""}`])} />}
    </Section>
  );
}

export function MotionDetail({ item }: DetailProps<"motion">) {
  const p = item.payload, src = displayUrl(p.media);
  const aspect = p.width && p.height ? p.width / p.height : item.cover?.width && item.cover?.height ? item.cover.width / item.cover.height : null;
  return (
    <DetailShell kind="motion" title={item.title} summary={item.summary} label={`Motion · ${VARIANT[p.variant]}`}>
      {src ? <Player src={src} poster={displayUrl(p.poster ?? item.cover?.media ?? null)} title={item.title} chapters={p.chapters} defaultLoop={p.loop || p.variant === "logo-animation"} defaultMuted={p.loop} autoPlay={p.loop} testIdPrefix="motion-player" aspect={aspect} />
        : p.chapters.length > 0 && <ChapterList chapters={p.chapters} testIdPrefix="motion-chapter" />}
      <MetaList testId="motion-meta" rows={[["Type", VARIANT[p.variant]], ["Length", p.durationS != null ? formatTime(p.durationS) : null], ["Size", p.width && p.height ? `${p.width} × ${p.height}` : null], ["Loop", p.loop ? "Muted loop" : null]]} />
      {p.spec && <SpecView spec={p.spec} />}
    </DetailShell>
  );
}

export function MotionSheet({ item, node, screenWidth, onViewChange }: SheetProps<"motion">) {
  const p = item.payload, src = displayUrl(p.media);
  if (!src) {
    const detail = sheetDetail(screenWidth);
    return (
      <SheetShell kind="motion" title={item.title} detail={detail}>
        <p className="text-xs text-muted-foreground">{VARIANT[p.variant]}</p>
        {detail === "full" && p.spec && <p data-testid="motion-sheet-spec" className="text-xs text-gray-300">{p.spec.kind} · {p.spec.lengthS} s · {p.spec.fps} fps · {p.spec.timeline.length} keys</p>}
      </SheetShell>
    );
  }
  return <VideoLikeSheet kind="motion" title={item.title} node={node} screenWidth={screenWidth} onViewChange={onViewChange} src={src} poster={displayUrl(p.poster ?? item.cover?.media ?? null)} chapters={p.chapters} durationS={p.durationS} defaultLoop={p.loop} />;
}
