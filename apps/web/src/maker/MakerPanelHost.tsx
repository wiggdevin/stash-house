"use client";
import { get as getEntity, getFrame, isSitePageView } from "@stash/doc";
import type { FrameNode, MakeType } from "@stash/schema";
import { useContext } from "react";
import type * as Y from "yjs";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { InSlot, PanelHeader } from "@/maker-canvas/panel-slot";
import { cn } from "@/lib/cn";
import { Button } from "@/ui";
import { MakeActions } from "./MakeActions";
import { useSiteBinding, viewOwner } from "./site/binding";
import { MAKER_PANELS } from "./registry";
import type { MakerPanel } from "./types";

export function selectedFrame(doc: Y.Doc, selectedNodeIds: string[]): FrameNode | null {
  if (selectedNodeIds.length !== 1) return null;
  const id = selectedNodeIds[0]!;
  const pid = getEntity<{ parentId?: string | null }>(doc, "artboards", id)?.parentId;
  return getFrame(doc, id) ?? (pid ? getFrame(doc, pid) : null);
}

function PageViewPanel({ canvasId, doc, frame, focusNodes }: { canvasId: string; doc: Y.Doc; frame: FrameNode; focusNodes?: (ids: readonly string[]) => void }) {
  const header = useContext(PanelHeader), binding = useSiteBinding(frame.makeId ?? null);
  const owner = binding.data && !binding.gone ? viewOwner(binding.data, frame, canvasId, (id) => getFrame(doc, id) ?? undefined) : null;
  return (
    <section aria-label="Site page view" className={cn("flex flex-col items-start gap-stack text-foreground", header ? "px-3 py-3" : "mx-2 my-2 rounded-card bg-surface p-4")} data-testid="site-page-view-notice" data-hotkey-boundary="" onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}>
      {!header && <h2 className="max-w-full truncate text-sm font-medium">{frame.name || frame.sitePage}</h2>}
      <p className="max-w-full text-sm break-words text-muted-foreground">
        {owner ? `This is the "${frame.sitePage}" page of "${owner.name || "Site"}"; build, save and export from the site's own frame.` : `This is the "${frame.sitePage}" page of a site whose own frame cannot be found on this canvas.`}
      </p>
      {owner && focusNodes && <Button size="sm" variant="secondary" onClick={() => focusNodes([owner.id])} data-testid="site-page-view-select-owner">Select site owner</Button>}
    </section>
  );
}

export function MakerPanelHost({ canvasId, doc, selectedNodeIds, focusNodes, panels = MAKER_PANELS }: {
  canvasId: string; doc: Y.Doc; selectedNodeIds: string[];
  focusNodes?: (ids: readonly string[]) => void; panels?: Record<MakeType, MakerPanel | null>;
}) {
  const google = useAgentCapabilities().authorityKey !== null, frame = selectedFrame(doc, selectedNodeIds);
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
