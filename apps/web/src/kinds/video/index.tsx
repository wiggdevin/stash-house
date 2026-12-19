"use client";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { Player } from "../shared/player";
import { CardShell, DetailShell, displayUrl, formatTime, MetaList, PosterTile } from "../shared/ui";
import { VideoLikeSheet } from "../shared/video-sheet";

export const VideoCard = ({ summary, inView }: CardProps) => <CardShell summary={summary}><PosterTile summary={summary} inView={inView} chip="Video" playable="video" /></CardShell>;

export function VideoDetail({ item }: DetailProps<"video">) {
  const p = item.payload, src = displayUrl(p.media);
  return (
    <DetailShell kind="video" title={item.title} label="Video" media>
      {src && <Player src={src} poster={displayUrl(p.poster ?? item.cover?.media ?? null)} title={item.title} chapters={p.chapters} defaultLoop defaultMuted={false} testIdPrefix="video-player" aspect={p.width && p.height ? p.width / p.height : null} />}
      <MetaList testId="video-meta" rows={[["Length", p.durationS != null ? formatTime(p.durationS) : null], ["Size", p.width && p.height ? `${p.width} × ${p.height}` : null]]} />
    </DetailShell>
  );
}

export function VideoSheet({ item, node, screenWidth, onViewChange }: SheetProps<"video">) {
  const p = item.payload;
  return <VideoLikeSheet kind="video" title={item.title} node={node} screenWidth={screenWidth} onViewChange={onViewChange} src={displayUrl(p.media)} poster={displayUrl(p.poster ?? item.cover?.media ?? null)} chapters={p.chapters} durationS={p.durationS} defaultLoop />;
}
