"use client";
import { PICKED_REFS_MAX } from "@stash/schema";
import { Expand } from "lucide-react";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { Button, MediaGrid, MediaTile } from "@/ui";
import { Panel } from "@/library/Panel";
import { Collection } from "./collection";
import { coverSrc, type ResultCardItem } from "./ResultCard";
import { useThreadActions } from "./actions";

export function Gallery({ items, open }: { items: readonly ResultCardItem[]; open: (item: ResultCardItem) => void }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [index, set] = useState<number | null>(null);
  const item = index === null ? null : items[index], url = item && coverSrc(item.cover);
  const openPanel = !!item;
  useLayoutEffect(() => {
    const dock = trigger.current?.closest<HTMLElement>("[data-dock-view]");
    if (!openPanel || !dock) return;
    // The dock stays mounted so its draft, controls and scroll position survive.
    const layout = () => { dock.dataset.gallery = window.innerWidth >= 1152 ? "beside" : "hidden"; };
    layout();
    window.addEventListener("resize", layout);
    return () => { window.removeEventListener("resize", layout); delete dock.dataset.gallery; };
  }, [openPanel]);
  return <>
    <Button ref={trigger} variant="quiet" size="sm" className="-ml-3 self-start" onClick={() => set(0)}><Expand aria-hidden className="size-4" />Expand gallery · {items.length}</Button>
    {item && <Panel title="Gallery" side close={() => set(null)}>
      <div className="grid h-[45dvh] place-items-center overflow-hidden rounded-card bg-raised">
        {url ? <ScopedImg src={url} alt={item.title} className="size-full min-h-0 object-contain" /> : <span>No picture available</span>}
      </div>
      <div aria-live="polite" className="flex items-center justify-between gap-3">
        <h3 className="text-base break-words">{item.title}</h3>
        <span className="shrink-0 text-muted-foreground">{(index ?? 0)+1} of {items.length}</span>
      </div>
      <GalleryActions key={item.itemId} item={item} open={() => { set(null); open(item); }} close={() => set(null)} />
      <MediaGrid>{items.map((entry, i) => {
        const label = entry.title || `Picture ${i + 1}`;
        return <Button key={entry.itemId} variant="quiet" className="min-w-0 rounded-card p-0 aria-pressed:ring-2 aria-pressed:ring-foreground" aria-label={label} aria-pressed={i === index} onClick={() => set(i)}
          onKeyDown={e => {
            const step = { ArrowLeft: -1, ArrowRight: 1, ArrowDown: 2, ArrowUp: -2 }[e.key];
            if (!step) return;
            e.preventDefault();
            const next = Math.max(0, Math.min(items.length - 1, i + step));
            (e.currentTarget.parentElement?.children[next] as HTMLElement)?.focus();
            set(next);
          }}>
          <MediaTile src={coverSrc(entry.cover)} label={label} />
        </Button>;
      })}</MediaGrid>
    </Panel>}
  </>;
}

// Keep an open board picker tied to the selected picture.
function GalleryActions({ item, open, close }: { item: ResultCardItem; open: () => void; close: () => void }) {
  const collection = useContext(Collection);
  const { placeItems, pick, feedback } = useThreadActions();
  const ref = collection?.references?.byItem.get(item.itemId);
  const picked = !!ref && collection?.picked.includes(ref.n);
  const canPick = ref && ref.status === "ready" && collection?.key && (picked || collection.picked.length < PICKED_REFS_MAX);
  return <>
    <div className="flex flex-wrap gap-2">
      <Button onClick={open}>Open</Button>
      <Button variant="secondary" onClick={() => pick([item.itemId], item.title)}>Save to board</Button>
      {placeItems && <Button variant="secondary" onClick={() => void placeItems([item])}>Place on canvas</Button>}
      <Button variant="secondary" disabled={!canPick} onClick={() => {
        if (!collection || !ref) return;
        if (!picked) collection.select([...collection.picked, ref.n]);
        close();
      }}>{picked ? "In chat" : "Use in chat"}</Button>
    </div>
    {!canPick && <p className="text-muted-foreground">{ref && collection && collection.picked.length >= PICKED_REFS_MAX ? "Remove a pick to add another." : "This picture isn’t ready to use in chat."}</p>}
    {feedback}
  </>;
}
