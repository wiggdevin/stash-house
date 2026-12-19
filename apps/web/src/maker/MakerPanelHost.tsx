"use client";
import { get as getEntity, getFrame, isSitePageView } from "@stash/doc";
import type { FrameNode, MakeType } from "@stash/schema";
import { useContext } from "react";
import type * as Y from "yjs";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { InSlot, PanelHeader } from "@/maker-canvas/panel-slot";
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
    <section aria-label="Site page view" className="mx-2 my-2 flex flex-col rounded-[16px] border border-gray-800 bg-gray-950 text-white" data-testid="site-page-view-notice" data-hotkey-boundary="" onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}>
      <div className="flex flex-col items-start gap-4 p-4">
        {header ? <h3 className="text-xs font-medium">Page view</h3> : <h2 className="text-sm font-medium">{frame.name || frame.sitePage}</h2>}
        <p className="text-[15px] leading-[22px] text-gray-400">
          {owner ? `This frame shows the "${frame.sitePage}" page of the site "${owner.name || "Site"}". Build, save and export the site from its own frame.` : `This frame shows the "${frame.sitePage}" page of a site whose own frame cannot be found on this canvas.`}
        </p>
        {owner && focusNodes && <button type="button" className="inline-flex h-8 items-center justify-center gap-1.5 self-start rounded-full border border-gray-800 px-3 text-[14px] leading-5 text-gray-200 transition-colors duration-over hover:border-white/30 hover:text-white" onClick={() => focusNodes([owner.id])} data-testid="site-page-view-select-owner">Select site owner</button>}
      </div>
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
