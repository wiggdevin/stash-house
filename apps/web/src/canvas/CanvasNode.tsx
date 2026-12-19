"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { appPath, ItemResponseSchema, type CanvasItemNode, type ItemSummary, type StashItem } from "@stash/schema";
import { useQuery } from "@tanstack/react-query";
import { memo, type PointerEvent as ReactPointerEvent } from "react";
import { GenerationPlaceholder } from "@/agent-ui/GenerationPlaceholder";
import type { SheetProps } from "@/contracts";
import { KIND_RENDERERS } from "@/kinds/registry";
import { LOD_PLAY_PX, lodFor, screenWidthOf, tileSizeFor } from "./cull";
import { Handles } from "./Handles";
import { ReferencePin } from "./ReferenceEditor";
import { LockMark } from "./LockMark";
import { PartBody, partCaption, partCaptionText } from "./part";
import type { Handle } from "./resize";
import { cardCustom } from "./sidebar/layer-tree";
import { summaryFromItem } from "./summary";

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
  node: CanvasItemNode;
  zoom: number;
  selected: boolean;
  handles?: boolean;
  knownSummary?: ItemSummary;
  onPointerDown: (e: ReactPointerEvent, id: string) => void;
  openReference?: (id: string) => void;
  onResizeDown: (e: ReactPointerEvent, id: string, handle?: Handle) => void;
  onViewChange: (id: string, view: Record<`view${string}`, unknown>) => boolean | void;
}

function CanvasNodeImpl({ node, zoom, selected, handles = true, knownSummary, onPointerDown, openReference, onResizeDown, onViewChange }: CanvasNodeProps) {
  const screenWidth = screenWidthOf(node, zoom);
  const lod = lodFor(node.display, screenWidth);
  const { data: item, isError } = useQuery({
    queryKey: itemQueryKey(node.itemId),
    queryFn: () => fetchItem(node.itemId),
    enabled: lod !== "dot" && !node.genStatus,
    retry: 1,
  });
  const missing = item === null || isError;
  const placeholder = item?.provenance?.generation?.provider === "mock";
  const summary = item ? summaryFromItem(item) : knownSummary;
  const w = node.width * (node.scaleX || 1), h = node.height * (node.scaleY || 1);
  const renderer = KIND_RENDERERS[node.itemKind];
  const part = node.part ? partCaption(item, node.part) : null;
  const partText = part ? partCaptionText(part) : "";
  const custom = cardCustom(node);
  const title = custom ?? (part ? `${node.cache.title}: ${partText}` : node.cache.title);
  const showCaption = lod !== "dot" && screenWidth >= 72;

  let body: React.ReactNode;
  if (node.genStatus) body = <GenerationPlaceholder node={node} />;
  else if (lod === "dot") body = <div className="size-full rounded-grid" style={{ background: node.cache.colors?.[0] ?? "rgb(var(--gray-800))" }} />;
  else if (node.part) body = <PartBody item={item} part={node.part} label={partText} embedded={node.detachedFrom ? node.embedded : null} />;
  else if (lod === "sheet" && item) {
    const Sheet = renderer.Sheet as React.ComponentType<SheetProps>;
    body = <Sheet item={item as SheetProps["item"]} node={node} screenWidth={screenWidth} onViewChange={(view) => onViewChange(node.id, view)} />;
  } else if (summary) {
    const Card = renderer.Card;
    body = <Card summary={summary} size={tileSizeFor(screenWidth)} inView={screenWidth >= LOD_PLAY_PX} />;
  } else {
    body = node.cache.cover
      ? <ScopedImg src={node.cache.cover} alt="" draggable={false} className="size-full object-cover" />
      : <div className="grid size-full place-items-center bg-gray-900 p-2 text-center text-xs text-muted-foreground">{node.cache.title}</div>;
  }

  return (
    <div
      data-testid={`canvas-node-${node.id}`} data-lod={lod} data-display={node.display} data-selected={selected || undefined}
      role="group" aria-label={`${renderer.label}: ${title}${node.referenceRole ? ", " + node.referenceRole : ""}`} aria-roledescription="canvas item"
      tabIndex={0} onPointerDown={(e) => onPointerDown(e, node.id)}
      className={`${node.locked ? "group/lock " : ""}absolute select-none focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-gray-300`}
      style={{
        left: node.left - w / 2, top: node.top - h / 2, width: w, height: h,
        transform: node.angle ? `rotate(${node.angle}deg)` : undefined, cursor: node.locked ? "default" : "grab",
      }}
    >
      {showCaption && (
        <div
          data-testid={`canvas-node-caption-${node.id}`} aria-hidden
          className="pointer-events-none absolute bottom-full left-0 flex items-baseline gap-1.5 truncate pb-1.5 text-[11px] leading-none whitespace-nowrap"
          style={{ width: screenWidth, transform: `scale(${1 / zoom})`, transformOrigin: "bottom left" }}
        >
          <span className="font-medium text-muted-foreground uppercase">{part ? part.kind : renderer.label}</span>
          <span className="truncate text-foreground">{part ? `${custom ?? part.detail}${node.detachedFrom ? `${custom || part.detail ? " " : ""}(detached)` : ""}` : title}</span>
        </div>
      )}
      <div
        className={`size-full rounded-grid bg-gray-900 [&_[data-testid=tile-chip]]:hidden ${lod === "sheet" ? "overflow-auto" : "pointer-events-none overflow-hidden"}`}
        style={{ boxShadow: selected ? `0 0 0 ${2 / zoom}px rgb(var(--brand))` : undefined }}
      >
        {body}
      </div>
      {lod !== "dot" && (missing || placeholder) && (
        <span
          data-testid={`canvas-node-${missing ? "missing" : "placeholder"}-${node.id}`}
          className="pointer-events-none absolute right-1 bottom-1 rounded-full bg-black/70 px-2 py-0.5 text-[11px] text-muted-foreground"
        >
          {missing ? "missing" : "placeholder"}
        </span>
      )}
      {(node.referenceNote || node.referenceRole) && <ReferencePin node={node} zoom={zoom} open={openReference} />}
      {node.locked && (lod !== "dot" || selected) && <LockMark testId={`canvas-node-lock-${node.id}`} zoom={zoom} shown={selected} />}
      {selected && handles && !node.locked && (
        <Handles
          zoom={zoom} label={`Resize ${title}`}
          testId={(h) => (h === "se" ? `canvas-node-resize-${node.id}` : `canvas-node-resize-${node.id}-${h}`)}
          onDown={(e, h) => onResizeDown(e, node.id, h)}
        />
      )}
    </div>
  );
}

export const CanvasNode = memo(CanvasNodeImpl);
