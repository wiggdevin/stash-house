"use client";

import { mediaUrl, type ItemSummary } from "@stash/schema";
import { useEffect, useRef, useState } from "react";
import { PosterTile } from "@/kinds/shared/ui";
import { api } from "@/library/api-client";
import { Panel } from "@/library/Panel";
import { Button, Field, focusRing, MediaFrame, MediaGrid } from "@/ui";
import { Action } from "@/ui/Action";
import { problem } from "./client";

/** A video of the library or a board. */
export interface VideoItem { id: string; title: string; url: string | null }
export const videoItem = ({ id, title, playable }: Pick<ItemSummary, "id" | "title" | "playable">): VideoItem => ({ id, title: title || "Untitled video", url: playable && mediaUrl(playable) });

/** Plays its video while on screen, so a search shows the motion itself. Off screen, or with reduced motion on, only the cover stays. */
function VideoTile({ item, choose }: { item: ItemSummary; choose: (item: VideoItem) => void }) {
  const frame = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false), [reduced, setReduced] = useState(false);
  useEffect(() => {
    const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(!!motion?.matches);
    update();
    motion?.addEventListener?.("change", update);
    return () => motion?.removeEventListener?.("change", update);
  }, []);
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => setVisible(entries.at(-1)!.isIntersecting));
    observer.observe(frame.current!);
    return () => observer.disconnect();
  }, []);
  return <Action className={`min-w-0 rounded-card text-left ${focusRing}`} onClick={() => choose(videoItem(item))}>
    <MediaFrame ref={frame} aria-hidden className="pointer-events-none aspect-square"><PosterTile summary={{ ...item, title: item.cover ? "" : "No preview" }} inView={visible && !reduced} /></MediaFrame>
    <span className="mt-1 block truncate text-sm">{item.title || "Untitled video"}</span>
  </Action>;
}

export function VideoPicker({ choose, close }: { choose: (item: VideoItem) => void; close: () => void }) {
  const [query, setQuery] = useState("");
  const [pageRequest, request] = useState<{ cursor: string | null }>({ cursor: null });
  const [page, setPage] = useState<{ items: ItemSummary[]; next: string | null }>();
  const [error, setError] = useState("");
  useEffect(() => {
    const { cursor } = pageRequest;
    const stop = new AbortController();
    const timer = setTimeout(() => {
      api.items({ kinds: "video,motion", q: query.trim() || undefined, limit: 24 }, cursor, stop.signal).then(({ items, pageInfo }) => {
        if (stop.signal.aborted) return;
        const found = items.filter(i => i.playable);
        setError("");
        setPage(old => ({ items: cursor && old ? [...old.items, ...found] : found, next: pageInfo.nextCursor }));
      }, e => { if (!stop.signal.aborted) setError(`Couldn’t load your videos. ${problem(e)}`); });
    }, cursor || !query ? 0 : 250);
    return () => { clearTimeout(timer); stop.abort(); };
  }, [query, pageRequest]);
  return <Panel title="Choose a video" close={close}>
    <Field type="search" label="Search your videos" value={query} onChange={e => { setPage(undefined); setError(""); request({ cursor: null }); setQuery(e.target.value); }} className="min-h-11" />
    {error && <p role="alert" className="text-destructive">{error}</p>}
    {!error && !page?.next && !page?.items.length && <p role="status" className="text-muted-foreground">{page ? "No videos found." : "Loading videos…"}</p>}
    <MediaGrid className="sm:grid-cols-3">
      {page?.items.map(item => <VideoTile key={item.id} item={item} choose={choose} />)}
    </MediaGrid>
    {page?.next && <Button size="lg" variant="secondary" onClick={() => { setError(""); request({ cursor: page.next }); }}>Show more</Button>}
  </Panel>;
}
