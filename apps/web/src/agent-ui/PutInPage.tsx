"use client";
import { makeFrames } from "@stash/doc";
import { createContext, useCallback, useContext, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import { PanelCanvas } from "@/genui";
import { Button } from "@/ui";
import { useDrafts } from "./drafts";
import type { GenerationResults } from "./GenerationResultActions";
import { pagePicture, pictureNames, placedInPage, putInPageText, type PageOffer, type PagePicture } from "./page-pictures";
import type { Turn } from "./thread";
import { Collection } from "./thread/collection";

export interface PageAsk { text: string; frameId: string | null; itemIds: string[]; refs: number[]; }
/** How a picture row sends its message. Only the canvas chat provides it. */
export const PageSender = createContext<{ busy: boolean; turns: readonly Turn[]; put: (ask: PageAsk) => void } | null>(null);

/** The frame that holds a site page: not a view of one of its other pages, and its desktop frame before its phone twin. */
export function pageFrameId(doc: Y.Doc, makeId: string): string | null {
  const own = makeFrames(doc, makeId).filter((f) => f.sitePage === undefined);
  return (own.find((f) => f.device !== "iphone") ?? own[0])?.id ?? null;
}

/** Offers the pictures an answer's cards made to the page that answer built. It sends an ordinary chat message, and only when pressed. */
export function PutInPage({ offer, results, className }: { offer: PageOffer; results: ReadonlyMap<PageOffer["cards"][number]["estimate"], GenerationResults>; className?: string }) {
  const sender = useContext(PageSender), { doc } = useContext(PanelCanvas), collection = useContext(Collection), drafts = useDrafts();
  const subscribe = useCallback((fn: () => void) => (!doc ? () => {} : (doc.on("update", fn), () => doc.off("update", fn))), [doc]);
  const frameId = useSyncExternalStore(subscribe, () => (doc ? pageFrameId(doc, offer.makeId) : null), () => null), references = collection?.references;
  if (!sender || !doc || !frameId || !collection?.key || !references) return null;
  const placed = placedInPage(sender.turns, offer.makeId);
  const pics = offer.cards.flatMap((c): PagePicture[] => { const r = results.get(c.estimate), pic = r && pagePicture(r, { reference: references.job, placed, gone: (id) => drafts.get(id) === "gone" }); return pic ? [pic] : []; });
  if (!pics.length) return null;
  const names = pictureNames(pics);
  return (
    <div data-testid="agent-put-in-page" className={className}>
      <p className="min-w-0 flex-1 text-muted-foreground">{names.charAt(0).toUpperCase() + names.slice(1)} {pics.length > 1 ? "are" : "is"} ready for the page</p>
      <Button size="sm" type="button" variant="primary" data-testid="agent-put-in-page-button" disabled={sender.busy}
        onClick={() => sender.put({ text: putInPageText(pics), frameId: pageFrameId(doc, offer.makeId), itemIds: pics.map((p) => p.itemId), refs: pics.flatMap((p) => p.n ?? []).sort((a, b) => a - b) })}>Put in the page</Button>
    </div>
  );
}
