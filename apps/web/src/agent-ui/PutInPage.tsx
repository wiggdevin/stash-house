"use client";
import { makeFrames } from "@stash/doc";
import { createContext, useCallback, useContext, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import { PanelCanvas } from "@/genui";
import { Button } from "@/ui";
import { useDrafts } from "./drafts";
import type { GenerationResults } from "./GenerationResultActions";
import { pageOffer, pagePicture, pictureNames, placedInPage, putInPageText, type PageOffer, type PagePicture } from "./page-pictures";
import type { AssistantTurn, Turn } from "./thread";
import { Collection } from "./thread/collection";

export interface PageAsk { text: string; frameId: string | null; itemIds: string[]; refs: number[]; }
/** How a picture row sends its message. Only the canvas chat provides it. */
export const PageSender = createContext<{ busy: boolean; turns: readonly Turn[]; put: (ask: PageAsk) => void } | null>(null);

/** The frame that holds a site page: not a view of one of its other pages, and its desktop frame before its phone twin. */
export function pageFrameId(doc: Y.Doc, makeId: string): string | null {
  const own = makeFrames(doc, makeId).filter((f) => f.sitePage === undefined);
  return (own.find((f) => f.device !== "iphone") ?? own[0])?.id ?? null;
}

/** Reads one plain value from the open canvas and keeps up with it while `watch` is on. */
function useCanvasValue(watch: boolean, read: (doc: Y.Doc) => string | null): string | null {
  const { doc } = useContext(PanelCanvas);
  const subscribe = useCallback((fn: () => void) => (!doc || !watch ? () => {} : (doc.on("update", fn), () => doc.off("update", fn))), [doc, watch]);
  return useSyncExternalStore(subscribe, () => (doc && watch ? read(doc) : null), () => null);
}

/** The page's frame while it is on this canvas. */
export const usePageFrame = (makeId: string | null | undefined): string | null => useCanvasValue(!!makeId, (doc) => pageFrameId(doc, makeId!));

/** The page an answer offers pictures for, kept up with the canvas. */
export function usePageOffer(turn: AssistantTurn): PageOffer | null {
  const makeId = useCanvasValue(turn.parts.some((p) => p.kind === "estimate"), (doc) => pageOffer(turn, (id) => pageFrameId(doc, id) !== null)?.makeId ?? null);
  return pageOffer(turn, (id) => id === makeId);
}

/** Offers the pictures an answer's cards made to the page that answer built. It sends an ordinary chat message, and only when pressed. */
export function PutInPage({ offer, results, className }: { offer: PageOffer; results: ReadonlyMap<PageOffer["cards"][number]["estimate"], GenerationResults>; className?: string }) {
  const sender = useContext(PageSender), frameId = usePageFrame(offer.makeId), collection = useContext(Collection), drafts = useDrafts(), references = collection?.references;
  if (!sender || !offer.makeId || !frameId || !collection?.key) return null;
  // With no numbers read yet, or none that could be, the pictures go by item.
  const placed = placedInPage(sender.turns, offer.makeId, references?.refs ?? []), { numbering } = collection;
  const pics = offer.cards.flatMap((c): PagePicture[] => { const r = results.get(c.estimate), pic = r && pagePicture(r, { reference: (job) => references?.job(job), numbering, placed, gone: (id) => drafts.get(id) === "gone" }); return pic ? [pic] : []; });
  if (!pics.length) return null;
  const names = pictureNames(pics);
  return (
    <div data-testid="agent-put-in-page" className={className}>
      <p className="min-w-0 flex-1 text-muted-foreground">{names.charAt(0).toUpperCase() + names.slice(1)} {pics.length > 1 ? "are" : "is"} ready for the page</p>
      <Button size="sm" type="button" variant="primary" data-testid="agent-put-in-page-button" disabled={sender.busy}
        onClick={() => sender.put({ text: putInPageText(pics), frameId, itemIds: pics.map((p) => p.itemId), refs: pics.flatMap((p) => p.n ?? []).sort((a, b) => a - b) })}>Put in the page</Button>
    </div>
  );
}
