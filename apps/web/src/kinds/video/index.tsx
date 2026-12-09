"use client";
import { useState } from "react";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { displayUrl, formatTime } from "../shared/media";
import { Player } from "../shared/player";
import { CardShell, DetailShell, MetaList, PosterTile } from "../shared/ui";
import { VideoLikeSheet } from "../shared/video-sheet";

export function VideoCard({ summary, inView }: CardProps) {
  return (
    <CardShell summary={summary}>
      <PosterTile summary={summary} inView={inView} chip="Video" playable="video" />
    </CardShell>
  );
}

export function VideoDetail({ item }: DetailProps<"video">) {
  const p = item.payload;
  const [loop, setLoop] = useState(true);
  const [muted, setMuted] = useState(false);
  const src = displayUrl(p.media);
  const poster = displayUrl(p.poster ?? item.cover?.media ?? null);
  return (
    <DetailShell kind="video" title={item.title} label="Video" media>
      {src ? (
        <Player
          src={src}
          poster={poster}
          title={item.title}
          chapters={p.chapters}
          loop={loop}
          muted={muted}
          onLoopChange={setLoop}
          onMutedChange={setMuted}
          testIdPrefix="video-player"
          aspect={p.width && p.height ? p.width / p.height : null}
        />
      ) : null}
      <MetaList
        testId="video-meta"
        rows={[
          ["Length", p.durationS != null ? formatTime(p.durationS) : null],
          ["Size", p.width && p.height ? `${p.width} × ${p.height}` : null],
        ]}
      />
    </DetailShell>
  );
}

export function VideoSheet({ item, node, screenWidth, onViewChange }: SheetProps<"video">) {
  const p = item.payload;
  return (
    <VideoLikeSheet
      kind="video"
      title={item.title}
      node={node}
      screenWidth={screenWidth}
      onViewChange={onViewChange}
      src={displayUrl(p.media)}
      poster={displayUrl(p.poster ?? item.cover?.media ?? null)}
      chapters={p.chapters}
      durationS={p.durationS}
      defaultLoop
    />
  );
}
