"use client";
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
  return getFrame(doc, id) ?? (getEntity<{ parentId?: string | null }>(doc, "artboards", id)?.parentId ? getFrame(doc, getEntity<{ parentId: string }>(doc, "artboards", id)!.parentId) : null);
}

export function MakerPanelHost({ canvasId, doc, selectedNodeIds, focusNodes, panels = MAKER_PANELS }: {
  canvasId: string; doc: Y.Doc; selectedNodeIds: string[];
  focusNodes?: (ids: readonly string[]) => void; panels?: Record<MakeType, MakerPanel | null>;
}) {
  const google = useAgentCapabilities().authorityKey !== null;
  const frame = selectedFrame(doc, selectedNodeIds);
  if (!frame) return null;
  if (isSitePageView(frame))
    return google ? null : <InSlot doc={doc}><PageViewPanel key={frame.id} canvasId={canvasId} doc={doc} frame={frame} focusNodes={focusNodes} /></InSlot>;
  const Panel = panels[frame.makeType];
  return (
    <>
      <MakeActions key={frame.id} canvasId={canvasId} doc={doc} frame={frame} />
      {Panel && <InSlot doc={doc}><Panel canvasId={canvasId} doc={doc} frame={frame} selectedNodeIds={selectedNodeIds} focusNodes={focusNodes} /></InSlot>}
    </>
  );
}
