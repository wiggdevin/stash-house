"use client";
/**
 * Inspector section for a selected page view (S3a-2a decision 9, 12): the view is presentation only, so there is no
 * Start, Save, Export or site editor here. It says which page it shows and offers "Select site owner" only for the
 * verified owner: the make's own frame (SiteState.frameId) on this canvas, a site frame of the same make (fix batch W1).
 * Values: the site panel's shell and its secondary pill button (panels/site.tsx).
 */
import { useContext } from "react";
import { PanelHeader } from "@/maker-canvas/panel-slot";
import { getFrame } from "@stash/doc";
import type { FrameNode } from "@stash/schema";
import type * as Y from "yjs";
import { useSiteBinding, viewOwner } from "./binding";

const shell = "mx-2 my-2 flex flex-col rounded-[16px] border border-gray-800 bg-gray-950 text-white";
const pill =
  "inline-flex h-8 items-center justify-center gap-1.5 self-start rounded-full border border-gray-800 px-3 text-[14px] leading-5 text-gray-200 transition-colors duration-over hover:border-white/30 hover:text-white";

export function PageViewPanel({ canvasId, doc, frame, focusNodes }: { canvasId: string; doc: Y.Doc; frame: FrameNode; focusNodes?: (ids: readonly string[]) => void }) {
  const header = useContext(PanelHeader);
  const binding = useSiteBinding(frame.makeId ?? null);
  const owner = binding.data && !binding.gone ? viewOwner(binding.data, frame, canvasId, (id) => getFrame(doc, id) ?? undefined) : null;
  return (
    <section
      aria-label="Site page view"
      className={shell}
      data-testid="site-page-view-notice"
      data-hotkey-boundary=""
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      <div className="flex flex-col items-start gap-4 p-4">
        {header ? <h3 className="text-xs font-medium">Page view</h3> : <h2 className="text-sm font-medium">{frame.name || frame.sitePage}</h2>}
        <p className="text-[15px] leading-[22px] text-gray-400">
          {owner
            ? `This frame shows the "${frame.sitePage}" page of the site "${owner.name || "Site"}". Build, save and export the site from its own frame.`
            : `This frame shows the "${frame.sitePage}" page of a site whose own frame cannot be found on this canvas.`}
        </p>
        {owner && focusNodes ? (
          <button type="button" className={pill} onClick={() => focusNodes([owner.id])} data-testid="site-page-view-select-owner">
            Select site owner
          </button>
        ) : null}
      </div>
    </section>
  );
}
