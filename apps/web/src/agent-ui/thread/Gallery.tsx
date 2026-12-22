"use client";
import { PICKED_REFS_MAX } from "@stash/schema";
import { Expand } from "lucide-react";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { PreviewImg } from "@/lib/preview-img";
import { Panel, pill, primary } from "@/library/Panel";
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
    <button ref={trigger} className={pill} onClick={() => set(0)}><Expand aria-hidden className="size-4" />Expand gallery · {items.length}</button>
    {item && <Panel title="Gallery" side close={() => set(null)}>
      <div className="grid h-[45dvh] place-items-center overflow-hidden rounded-grid bg-gray-900">
        {url ? <ScopedImg src={url} alt={item.title} className="size-full min-h-0 object-contain" /> : <span>No picture available</span>}
      </div>
      <div aria-live="polite" className="flex items-center justify-between gap-3">
        <h3 className="text-base break-words">{item.title}</h3>
        <span className="shrink-0 text-muted-foreground">{(index ?? 0)+1} of {items.length}</span>
      </div>
      <GalleryActions key={item.itemId} item={item} open={() => { set(null); open(item); }} close={() => set(null)} />
      <div className="grid grid-cols-4 gap-2 sm:grid-cols-5">{items.map((entry, i) => {
        const src = coverSrc(entry.cover);
        return <button key={entry.itemId} className="aspect-square overflow-hidden rounded-grid bg-gray-900 aria-pressed:ring-2 aria-pressed:ring-white" aria-label={entry.title || `Picture ${i+1}`} aria-pressed={i === index} onClick={() => set(i)}>
          {src ? <PreviewImg src={src} sizes="96px" fallbackWidth={160} alt="" loading="lazy" decoding="async" className="size-full object-cover" /> : i+1}
        </button>;
      })}</div>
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
      <button className={primary} onClick={open}>Open</button>
      <button className={pill} onClick={() => pick([item.itemId], item.title)}>Save to board</button>
      {placeItems && <button className={pill} onClick={() => void placeItems([item])}>Place on canvas</button>}
      <button className={pill} disabled={!canPick} onClick={() => {
        if (!collection || !ref) return;
        if (!picked) collection.select([...collection.picked, ref.n]);
        close();
      }}>{picked ? "In chat" : "Use in chat"}</button>
    </div>
    {!canPick && <p className="text-muted-foreground">{ref && collection && collection.picked.length >= PICKED_REFS_MAX ? "Remove a pick to add another." : "This picture isn’t ready to use in chat."}</p>}
    {feedback}
  </>;
}
