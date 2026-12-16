"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { appPath } from "@stash/schema";
/**
 * One item node on the canvas. Level of detail by on-screen width: a colour chip below LOD_DOT_PX, the kind's
 * Sheet when display is "sheet" and the node is wide enough and the item is loaded, otherwise the kind's Card
 * (small/medium/large by width). Before the item loads the node draws from its cache (title, cover). An exploded part
 * node draws only its part (canvas/part.tsx), at every level above the dot.
 *
 * The kind chip that cards draw inside the picture (TileChip, bottom-left) is hidden on the canvas: on a node it sat
 * over the content (QA gap 9: "FONT" over the font specimen's sample line). The node's caption above its box, in
 * canvas chrome at a constant screen size, names the kind and title instead, as frame names do in Figma or Morphic.
 */
import { ItemResponseSchema, type CanvasItemNode, type ItemSummary, type StashItem } from "@stash/schema";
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

/** GET /api/items/:id, parsed. null when the item is gone (the node keeps drawing from its cache). */
/** `scope` fixes the workspace (`""`: unscoped) instead of reading it from the address at request time. */
export async function fetchItem(itemId: string, signal?: AbortSignal, scope?: { workspaceId: string }): Promise<StashItem | null> {
  const res = await fetch(appPath(`/api/items/${encodeURIComponent(itemId)}`, scope), signal ? { signal } : undefined);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET /api/items/${itemId} failed: ${res.status}`);
  const parsed = ItemResponseSchema.safeParse(await res.json());
  if (!parsed.success) throw new Error(`GET /api/items/${itemId}: response does not match the contract`);
  return parsed.data.item;
}

export interface CanvasNodeProps {
  node: CanvasItemNode;
  zoom: number;
  selected: boolean;
  /** Draw this node's own resize handles (off when it is part of a group selection, which has one box). */
  handles?: boolean;
  /** Summary known from the tray (draws the Card before the full item loads). */
  knownSummary?: ItemSummary;
  onPointerDown: (e: ReactPointerEvent, id: string) => void;
  openReference?: (id: string) => void;
  onResizeDown: (e: ReactPointerEvent, id: string, handle?: Handle) => void;
  /** False when the host refused the write (a held gesture, an invalid value). */
  onViewChange: (id: string, view: Record<`view${string}`, unknown>) => boolean | void;
}

function CanvasNodeImpl({ node, zoom, selected, handles = true, knownSummary, onPointerDown, openReference, onResizeDown, onViewChange }: CanvasNodeProps) {
  const screenWidth = screenWidthOf(node, zoom);
  const lod = lodFor(node.display, screenWidth);
  const { data: item, isError } = useQuery({
    queryKey: itemQueryKey(node.itemId),
    queryFn: () => fetchItem(node.itemId),
    // A generation placeholder's item exists only once the job succeeds (then genStatus is cleared).
    enabled: lod !== "dot" && !node.genStatus,
    retry: 1,
  });
  const missing = item === null || isError;
  // A mock result is a placeholder, not a real image (dock intent decision 2).
  const placeholder = item?.provenance?.generation?.provider === "mock";
  const summary = item ? summaryFromItem(item) : knownSummary;
  const w = node.width * (node.scaleX || 1);
  const h = node.height * (node.scaleY || 1);
  const renderer = KIND_RENDERERS[node.itemKind];
  // A part is named in plain words ("Palette", "Asset 2 · logo"), never by its path "assets[1]" (review WARN 11).
  const part = node.part ? partCaption(item, node.part) : null;
  const partText = part ? partCaptionText(part) : "";
  const custom = cardCustom(node);
  const title = custom ?? (part ? `${node.cache.title}: ${partText}` : node.cache.title);
  // Whole items and parts get a caption above the box once it is wide enough to read.
  const showCaption = lod !== "dot" && screenWidth >= 72;

  let body: React.ReactNode;
  if (node.genStatus) {
    body = <GenerationPlaceholder node={node} />;
  } else if (lod === "dot") {
    body = <div className="size-full rounded-grid" style={{ background: node.cache.colors?.[0] ?? "rgb(var(--gray-800))" }} />;
  } else if (node.part) {
    // An exploded part draws itself, never the parent's card or cover (audit #3).
    body = <PartBody item={item} part={node.part} label={partText} embedded={node.detachedFrom ? node.embedded : null} />;
  } else if (lod === "sheet" && item) {
    const Sheet = renderer.Sheet as React.ComponentType<SheetProps>;
    body = (
      <Sheet
        item={item as SheetProps["item"]}
        node={node}
        screenWidth={screenWidth}
        onViewChange={(view) => onViewChange(node.id, view)}
      />
    );
  } else if (summary) {
    const Card = renderer.Card;
    body = <Card summary={summary} size={tileSizeFor(screenWidth)} inView={screenWidth >= LOD_PLAY_PX} />;
  } else {
    body = node.cache.cover ? (
      // eslint-disable-next-line @next/next/no-img-element
      <ScopedImg src={node.cache.cover} alt="" draggable={false} className="size-full object-cover" />
    ) : (
      <div className="grid size-full place-items-center bg-gray-900 p-2 text-center text-xs text-muted-foreground">{node.cache.title}</div>
    );
  }

  return (
    <div
      data-testid={`canvas-node-${node.id}`}
      data-lod={lod}
      data-display={node.display}
      data-selected={selected || undefined}
      role="group"
      aria-label={`${renderer.label}: ${title}${node.referenceRole ? ", " + node.referenceRole : ""}`}
      aria-roledescription="canvas item"
      tabIndex={0}
      onPointerDown={(e) => onPointerDown(e, node.id)}
      className={`${node.locked ? "group/lock " : ""}absolute select-none focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-gray-300`}
      style={{
        left: node.left - w / 2,
        top: node.top - h / 2,
        width: w,
        height: h,
        transform: node.angle ? `rotate(${node.angle}deg)` : undefined,
        cursor: node.locked ? "default" : "grab",
      }}
    >
      {showCaption ? (
        <div
          data-testid={`canvas-node-caption-${node.id}`}
          aria-hidden
          className="pointer-events-none absolute bottom-full left-0 flex items-baseline gap-1.5 truncate pb-1.5 text-[11px] leading-none whitespace-nowrap"
          style={{ width: screenWidth, transform: `scale(${1 / zoom})`, transformOrigin: "bottom left" }}
        >
          <span className="font-medium text-muted-foreground uppercase">{part ? part.kind : renderer.label}</span>
          <span className="truncate text-foreground">{part ? `${custom ?? part.detail}${node.detachedFrom ? `${custom || part.detail ? " " : ""}(detached)` : ""}` : title}</span>
        </div>
      ) : null}
      {/* Sheets are interactive; cards are pictures, so they do not take pointer events from the drag. */}
      <div
        className={
          "size-full rounded-grid bg-gray-900 [&_[data-testid=tile-chip]]:hidden " +
          (lod === "sheet" ? "overflow-auto" : "pointer-events-none overflow-hidden")
        }
        style={{ boxShadow: selected ? `0 0 0 ${2 / zoom}px rgb(var(--brand))` : undefined }}
      >
        {body}
      </div>
      {missing && lod !== "dot" ? (
        <span
          data-testid={`canvas-node-missing-${node.id}`}
          className="pointer-events-none absolute right-1 bottom-1 rounded-full bg-black/70 px-2 py-0.5 text-[11px] text-muted-foreground"
        >
          missing
        </span>
      ) : null}
      {placeholder && lod !== "dot" ? (
        <span
          data-testid={`canvas-node-placeholder-${node.id}`}
          className="pointer-events-none absolute right-1 bottom-1 rounded-full bg-black/70 px-2 py-0.5 text-[11px] text-muted-foreground"
        >
          placeholder
        </span>
      ) : null}
      {(node.referenceNote || node.referenceRole) && (
        <ReferencePin node={node} zoom={zoom} open={openReference} />
      )}
      {node.locked && (lod !== "dot" || selected) ? <LockMark testId={`canvas-node-lock-${node.id}`} zoom={zoom} shown={selected} /> : null}
      {selected && handles && !node.locked ? (
        <Handles
          zoom={zoom}
          label={`Resize ${title}`}
          testId={(h) => (h === "se" ? `canvas-node-resize-${node.id}` : `canvas-node-resize-${node.id}-${h}`)}
          onDown={(e, h) => onResizeDown(e, node.id, h)}
        />
      ) : null}
    </div>
  );
}

export const CanvasNode = memo(CanvasNodeImpl);

