"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { KeepOriginals } from "@/lib/preview-img";
import { appPath, ItemResponseSchema, type CanvasItemNode, type ItemSummary, type StashItem } from "@stash/schema";
import { useQuery } from "@tanstack/react-query";
import { memo, type PointerEvent as ReactPointerEvent } from "react";
import { GenerationPlaceholder } from "@/agent-ui/GenerationPlaceholder";
import type { SheetProps } from "@/contracts";
import { Badge } from "@/ui";
import { KIND_RENDERERS } from "@/kinds/registry";
import { LOD_PLAY_PX, lodFor, screenWidthOf, tileSizeFor } from "./cull";
import { Handles } from "./Handles";
import { LockMark } from "./LockMark";
import { PartBody, partCaption, partCaptionText } from "./part";
import { ReferencePin } from "./ReferenceEditor";
import { SelectionRing } from "./SelectionRing";
import type { Handle } from "./resize";
import { cardCustom } from "./sidebar/layer-tree";
import { summaryFromItem } from "./summary";
import { scaledSize } from "./utils";

export const itemQueryKey = (itemId: string) => ["canvas-item", itemId] as const;

export async function fetchItem(itemId: string, signal?: AbortSignal, scope?: { workspaceId: string }): Promise<StashItem | null> {
  const res = await fetch(appPath(`/api/items/${encodeURIComponent(itemId)}`, scope), signal ? { signal } : undefined);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET /api/items/${itemId} failed: ${res.status}`);
  const parsed = ItemResponseSchema.safeParse(await res.json());
  if (!parsed.success) throw new Error(`GET /api/items/${itemId}: response does not match the contract`);
  return parsed.data.item;
}

interface CanvasNodeProps {
  node: CanvasItemNode; zoom: number; selected: boolean; handles?: boolean; knownSummary?: ItemSummary;
  onPointerDown: (e: ReactPointerEvent, id: string) => void; openReference?: (id: string) => void;
  onResizeDown: (e: ReactPointerEvent, id: string, handle?: Handle) => void;
  onViewChange: (id: string, view: Record<`view${string}`, unknown>) => boolean | void;
}

export const CanvasNode = memo(function CanvasNode({ node, zoom, selected, handles = true, knownSummary, onPointerDown, openReference, onResizeDown, onViewChange }: CanvasNodeProps) {
  const screenWidth = screenWidthOf(node, zoom), lod = lodFor(node.display, screenWidth);
  const { data: item, isError } = useQuery({ queryKey: itemQueryKey(node.itemId), queryFn: () => fetchItem(node.itemId), enabled: lod !== "dot" && !node.genStatus, retry: 1 });
  const missing = item === null || isError, placeholder = item?.provenance?.generation?.provider === "mock", summary = item ? summaryFromItem(item) : knownSummary;
  const { w, h } = scaledSize(node), renderer = KIND_RENDERERS[node.itemKind];
  const part = node.part ? partCaption(item, node.part) : null, partText = part ? partCaptionText(part) : "";
  const custom = cardCustom(node), title = custom ?? (part ? `${node.cache.title}: ${partText}` : node.cache.title);
  const showCaption = lod !== "dot" && screenWidth >= 72;

  let body: React.ReactNode;
  if (node.genStatus) body = <GenerationPlaceholder node={node} />;
  else if (lod === "dot") body = <div className="size-full rounded-grid bg-gray-800" style={{ background: node.cache.colors?.[0] }} />;
  else if (node.part) body = <PartBody item={item} part={node.part} label={partText} embedded={node.detachedFrom ? node.embedded : null} />;
  else if (lod === "sheet" && item) { const Sheet = renderer.Sheet as React.ComponentType<SheetProps>; body = <Sheet item={item as SheetProps["item"]} node={node} screenWidth={screenWidth} onViewChange={(view) => onViewChange(node.id, view)} />; }
  else if (summary) { const Card = renderer.Card; body = <Card summary={summary} size={tileSizeFor(screenWidth)} inView={screenWidth >= LOD_PLAY_PX} />; }
  else body = node.cache.cover ? <ScopedImg src={node.cache.cover} alt="" draggable={false} className="size-full object-cover" /> : <div className="grid size-full place-items-center bg-gray-900 p-2 text-center text-xs text-muted-foreground">{node.cache.title}</div>;

  return (
    <div data-testid={`canvas-node-${node.id}`} data-lod={lod} data-display={node.display} data-selected={selected || undefined}
      role="group" aria-label={`${renderer.label}: ${title}${node.referenceRole ? ", " + node.referenceRole : ""}`} aria-roledescription="canvas item"
      tabIndex={0} onPointerDown={(e) => onPointerDown(e, node.id)}
      className={`${node.locked ? "group/lock " : ""}absolute select-none focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-gray-300`}
      style={{ left: node.left - w / 2, top: node.top - h / 2, width: w, height: h, transform: node.angle ? `rotate(${node.angle}deg)` : undefined, cursor: node.locked ? "default" : "grab" }}>
      {showCaption && (
        <div data-testid={`canvas-node-caption-${node.id}`} aria-hidden className={"absolute bottom-full left-0 truncate pb-1.5 text-xs leading-none " + (node.locked ? "cursor-default " : "cursor-grab ") + (selected ? "text-white" : "text-muted-foreground")}
          style={{ width: screenWidth, transform: `scale(${1 / zoom})`, transformOrigin: "bottom left" }}>
          {part ? [part.kind, custom ?? part.detail, node.detachedFrom && "(detached)"].filter(Boolean).join(" ") : title}
        </div>
      )}
      <div className={`size-full rounded-grid bg-gray-900 [&_[data-testid=tile-chip]]:hidden ${lod === "sheet" ? "overflow-auto" : "pointer-events-none overflow-hidden"}`}>
        {/* A node can be zoomed far past any preview width: cards, sheets and parts show originals here. */}
        <KeepOriginals>{body}</KeepOriginals>
      </div>
      {selected && <SelectionRing width={2 / zoom} className="rounded-grid" />}
      {lod !== "dot" && (missing || placeholder) && (
        <Badge data-testid={`canvas-node-${missing ? "missing" : "placeholder"}-${node.id}`} className="pointer-events-none absolute right-1 bottom-1 origin-bottom-right" style={{ transform: `scale(${1 / zoom})` }}>{missing ? "Missing" : "Placeholder"}</Badge>
      )}
      {(node.referenceNote || node.referenceRole) && <ReferencePin node={node} zoom={zoom} open={openReference} />}
      {node.locked && (lod !== "dot" || selected) && <LockMark testId={`canvas-node-lock-${node.id}`} zoom={zoom} shown={selected} />}
      {selected && handles && !node.locked && (
        <Handles zoom={zoom} label={`Resize ${title}`} testId={(h) => (h === "se" ? `canvas-node-resize-${node.id}` : `canvas-node-resize-${node.id}-${h}`)} onDown={(e, h) => onResizeDown(e, node.id, h)} />
      )}
    </div>
  );
});
