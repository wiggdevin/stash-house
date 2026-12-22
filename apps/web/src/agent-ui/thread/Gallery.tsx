"use client";
import { PICKED_REFS_MAX } from "@stash/schema";
import { Expand } from "lucide-react";
import { useContext, useState } from "react";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { Panel, pill, primary } from "@/library/Panel";
import { Collection } from "./collection";
import { coverSrc, type ResultCardItem } from "./ResultCard";
import { useThreadActions } from "./actions";

export function Gallery({ items, open }: { items: readonly ResultCardItem[]; open: (item: ResultCardItem) => void }) {
  const [index, set] = useState<number | null>(null);
  const item = index === null ? null : items[index], url = item && coverSrc(item.cover);
  return <>
    <button className={pill} onClick={() => set(0)}><Expand aria-hidden className="size-4" />Expand gallery · {items.length}</button>
    {item && <Panel title="Gallery" side close={() => set(null)}>
      <div className="grid h-[45dvh] place-items-center overflow-hidden rounded-grid bg-gray-900">
        {url ? <ScopedImg src={url} alt={item.title} className="size-full min-h-0 object-contain" /> : <span>No picture available</span>}
      </div>
      <h3 aria-live="polite" className="text-base break-words">{item.title}</h3>
      <GalleryActions key={item.itemId} item={item} open={() => { set(null); open(item); }} close={() => set(null)} />
      <div className="grid grid-cols-4 gap-2 sm:grid-cols-5">{items.map((entry, i) => {
        const src = coverSrc(entry.cover);
        return <button key={entry.itemId} className="aspect-square overflow-hidden rounded-grid bg-gray-900 aria-pressed:ring-2 aria-pressed:ring-white" aria-label={entry.title || `Picture ${i+1}`} aria-pressed={i === index} onClick={() => set(i)}>
          {src ? <ScopedImg src={src} alt="" className="size-full object-cover" /> : i+1}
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
