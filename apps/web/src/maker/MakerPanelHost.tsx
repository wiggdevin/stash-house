"use client";
/**
 * Mounts the maker panel for the selected frame (integrator; mounted by CanvasHost next to CanvasAgentLayer).
 * The frame is the one selected node when it is a frame, or the parent frame of one selected native node.
 * Also mounts the Make actions (export, save to the Made board) for every frame type. Every panel lands in the canvas
 * inspector's panel slot (InSlot), so the inspector is the one right-hand dock: no panel floats over the frame, the
 * toolbar, the prompt bar or another panel, and under 640px there is one bottom sheet (canvas audit 2026-12-07, #1).
 */
import { get as getEntity, getFrame, isSitePageView } from "@stash/doc";
import type { FrameNode, MakeType } from "@stash/schema";
import type * as Y from "yjs";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { InSlot } from "@/maker-canvas/panel-slot";
import { MakeActions } from "./MakeActions";
import { PageViewPanel } from "./site/PageViewPanel";
import { MAKER_PANELS } from "./registry";
import type { MakerPanel } from "./types";

export function selectedFrame(doc: Y.Doc, selectedNodeIds: string[]): FrameNode | null {
  if (selectedNodeIds.length !== 1) return null;
  const id = selectedNodeIds[0]!;
  const direct = getFrame(doc, id);
  if (direct) return direct;
  const node = getEntity<{ parentId?: string | null }>(doc, "artboards", id);
  return node?.parentId ? getFrame(doc, node.parentId) : null;
}

export function MakerPanelHost({
  canvasId,
  doc,
  selectedNodeIds,
  focusNodes,
  panels = MAKER_PANELS,
}: {
  canvasId: string;
  doc: Y.Doc;
  selectedNodeIds: string[];
  focusNodes?: (ids: readonly string[]) => void;
  panels?: Record<MakeType, MakerPanel | null>;
}) {
  const google = useAgentCapabilities().authorityKey !== null;
  const frame = selectedFrame(doc, selectedNodeIds);
  if (!frame) return null;
  // A page view (S3a-2a) never gets Save, Export, Start or an editor: they would mint or act on a make for it. In
  // Google mode nothing new mounts for it (decision 13, fix batch B5).
  if (isSitePageView(frame))
    return google ? null : (
      <InSlot doc={doc}>
        <PageViewPanel key={frame.id} canvasId={canvasId} doc={doc} frame={frame} focusNodes={focusNodes} />
      </InSlot>
    );
  const Panel = panels[frame.makeType];
  return (
    <>
      <MakeActions key={frame.id} canvasId={canvasId} doc={doc} frame={frame} />
      {Panel ? (
        <InSlot doc={doc}>
          <Panel canvasId={canvasId} doc={doc} frame={frame} selectedNodeIds={selectedNodeIds} focusNodes={focusNodes} />
        </InSlot>
      ) : null}
    </>
  );
}
