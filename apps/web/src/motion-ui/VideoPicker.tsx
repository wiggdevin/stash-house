"use client";

import { mediaUrl, type ItemSummary } from "@stash/schema";
import { useEffect, useState } from "react";
import { useScopedPath } from "@/lib/auth/scoped-tags";
import { api } from "@/library/api-client";
import { Panel } from "@/library/Panel";
import { Button, Field, focusRing, MediaGrid, MediaTile } from "@/ui";
import { Action } from "@/ui/Action";
import { problem } from "./client";

/** A video of the library or a board. */
export interface VideoItem { id: string; title: string; url: string | null }
export const videoItem = ({ id, title, playable }: Pick<ItemSummary, "id" | "title" | "playable">): VideoItem => ({ id, title: title || "Untitled video", url: playable && mediaUrl(playable) });

export function VideoPicker({ choose, close }: { choose: (item: VideoItem) => void; close: () => void }) {
  const scoped = useScopedPath();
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
      {page?.items.map(item => <Action key={item.id} className={`min-w-0 rounded-card text-left ${focusRing}`} onClick={() => choose(videoItem(item))}>
        <MediaTile src={item.cover && scoped(mediaUrl(item.cover.media))} label="No preview" />
        <span className="mt-1 block truncate text-sm">{item.title || "Untitled video"}</span>
      </Action>)}
    </MediaGrid>
    {page?.next && <Button size="lg" variant="secondary" onClick={() => { setError(""); request({ cursor: page.next }); }}>Show more</Button>}
  </Panel>;
}
