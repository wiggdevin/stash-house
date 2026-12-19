"use client";
import { createLibrary, defineComponent } from "@openuidev/react-lang";
import type { ToolResultItem } from "@stash/schema";
import { useContext, useEffect, useRef, useState } from "react";
import { ToolResultCards } from "@/agent-ui/thread/actions";
import { useResultColumns } from "@/agent-ui/thread/ResultCards";
import { summaryFromItem } from "@/canvas/summary";
import { PanelControls } from "../../host";
import { fetchLibraryItem, PANEL_BUTTON, PanelHead, PanelRenderer } from "../panel-ui";
import { campaignProps, chatLibraryId, itemGridProps, paletteProps } from "./source";

export { itemGridProps };
const INPUT_CLS = "w-full min-w-0 rounded-lg border border-gray-800 bg-gray-950 px-3 py-2 text-sm text-white";

const Palette = defineComponent({
  name: "Palette", description: "Preview colours and apply them to the selected frame.", props: paletteProps,
  component: function PaletteCard({ props }) {
    const controls = useContext(PanelControls);
    return (
      <>
        <PanelHead kind="Made by the agent" title={props.title} />
        <ul aria-label="Palette colours" className="my-3 grid grid-flow-col auto-cols-fr gap-1.5">
          {props.swatches.map((hex, i) => (
            <li key={i} className="flex min-w-0 flex-col gap-1" title={hex}>
              <span data-testid="genui-swatch" className="h-10 rounded-md shadow-[inset_0_0_0_1px_rgb(255_255_255/.12)]" style={{ backgroundColor: hex }} />
              <span className="truncate font-mono text-[10px] leading-3 text-gray-400 uppercase">{hex}</span>
            </li>
          ))}
        </ul>
        <button type="button" className={PANEL_BUTTON} disabled={!controls.canApply} onClick={() => controls.act({ kind: "apply_palette", swatches: props.swatches })}>
          {controls.status === "Palette applied" ? controls.status : (controls.applyLabel ?? "Apply to selected frame")}
        </button>
      </>
    );
  },
});

const CampaignBriefForm = defineComponent({
  name: "CampaignBriefForm", description: "Ask the person for the campaign objective and audience.", props: campaignProps,
  component: function BriefCard({ props }) {
    const controls = useContext(PanelControls);
    const [objective, setObjective] = useState(controls.brief?.objective ?? "");
    const [audience, setAudience] = useState(controls.brief?.audience ?? "");
    return (
      <form onSubmit={(e) => { e.preventDefault(); if (controls.canAnswer) controls.act({ kind: "answer", objective, audience }); }}>
        <PanelHead kind="Made by the agent" title={props.title} />
        <fieldset disabled={!controls.canAnswer} className="my-3 grid min-w-0 gap-2 text-xs text-muted-foreground">
          <label className="flex min-w-0 flex-col gap-1">Campaign objective<input className={INPUT_CLS} maxLength={500} required value={objective} onChange={(e) => setObjective(e.target.value)} /></label>
          <label className="flex min-w-0 flex-col gap-1">Audience<input className={INPUT_CLS} maxLength={500} required value={audience} onChange={(e) => setAudience(e.target.value)} /></label>
        </fieldset>
        <button type="submit" className={PANEL_BUTTON} disabled={!controls.canAnswer || !objective.trim() || !audience.trim()}>
          {controls.status === "Brief sent" ? controls.status : "Send brief"}
        </button>
      </form>
    );
  },
});

export function ItemGridCards({ itemIds }: { itemIds: readonly string[] }) {
  const [cards, setCards] = useState<ToolResultItem[] | null>(null);
  const loading = useRef<HTMLDivElement>(null), cols = useResultColumns(loading, cards === null), key = itemIds.join(",");
  useEffect(() => {
    const c = new AbortController();
    Promise.all([...new Set(key.split(","))].map(async (id): Promise<ToolResultItem | null> => {
      const item = await fetchLibraryItem(id, c.signal);
      if (!item) return null;
      const s = summaryFromItem(item);
      return { itemId: s.id, title: s.title, cover: s.cover?.media ?? null };
    })).then((got) => { if (!c.signal.aborted) setCards(got.filter((x): x is ToolResultItem => !!x)); });
    return () => c.abort();
  }, [key]);
  if (!cards) {
    return (
      <div ref={loading} data-testid="genui-item-grid-loading" role="status" className={cols === 2 ? "grid grid-cols-2 gap-2" : "grid grid-cols-3 gap-2"}>
        <span className="sr-only">Loading items…</span>
        {Array.from({ length: new Set(key.split(",")).size }, (_, i) => <span key={i} aria-hidden className="aspect-square rounded-md bg-gray-900 pointer-coarse:mb-12" />)}
        <span aria-hidden className="col-span-full h-4 max-sm:h-11" />
      </div>
    );
  }
  return cards.length ? <div data-testid="genui-item-grid"><ToolResultCards items={cards} label="Items from the agent" /></div> : <p className="text-xs text-muted-foreground">No items found.</p>;
}

export const itemsLabel = (n: number) => (n === 1 ? "1 item" : `${n} items`);
const ItemGrid = defineComponent({
  name: "ItemGrid", description: "Show library items as result cards (item ids only).", props: itemGridProps,
  component: ({ props }) => <><PanelHead kind="Made by the agent" title={itemsLabel(new Set(props.itemIds).size)} /><div className="mt-2"><ItemGridCards itemIds={props.itemIds} /></div></>,
});

const library = createLibrary({ id: chatLibraryId, components: [Palette, CampaignBriefForm, ItemGrid] });
export default function ChatRenderer({ program, live }: { program: string; live: boolean }) { return <PanelRenderer library={library} program={program} live={live} />; }
