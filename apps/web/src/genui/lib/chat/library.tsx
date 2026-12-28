"use client";
import { Button, Field } from "@/ui";
import { createLibrary, defineComponent } from "@openuidev/react-lang";
import type { ToolResultItem } from "@stash/schema";
import { useContext, useEffect, useRef, useState } from "react";
import { ToolResultCards } from "@/agent-ui/thread/actions";

import { summaryFromItem } from "@/canvas/summary";
import { PanelControls } from "../../host";
import { fetchLibraryItem, PanelHead, PanelRenderer, SWATCH_GRID } from "../panel-ui";
import { campaignProps, chatLibraryId, itemGridProps, paletteProps } from "./source";

export { itemGridProps };

const Palette = defineComponent({
  name: "Palette", description: "Preview colours and apply them to the selected frame.", props: paletteProps,
  component: function PaletteCard({ props }) {
    const controls = useContext(PanelControls);
    return (
      <div className="grid gap-stack">
        <PanelHead kind="Made by the agent" title={props.title} />
        <ul aria-label="Palette colours" className={SWATCH_GRID}>
          {props.swatches.map((hex, i) => (
            <li key={i} className="flex min-w-0 flex-col gap-1" title={hex}>
              <span data-testid="genui-swatch" className="h-12 rounded-row inner-rim" style={{ backgroundColor: hex }} />
              <span className="truncate font-mono text-xs leading-4 text-muted-foreground uppercase">{hex}</span>
            </li>
          ))}
        </ul>
        <Button type="button" disabled={!controls.canApply} onClick={() => controls.act({ kind: "apply_palette", swatches: props.swatches })}>
          {controls.status === "Palette applied" ? controls.status : (controls.applyLabel ?? "Apply to selected frame")}
        </Button>
      </div>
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
      <form className="grid gap-stack" onSubmit={(e) => { e.preventDefault(); if (controls.canAnswer) controls.act({ kind: "answer", objective, audience }); }}>
        <PanelHead kind="Made by the agent" title={props.title} />
        <fieldset disabled={!controls.canAnswer} className="grid min-w-0 gap-stack">
          <Field label="Campaign objective" maxLength={500} required value={objective} onChange={(e) => setObjective(e.target.value)} />
          <Field label="Audience" maxLength={500} required value={audience} onChange={(e) => setAudience(e.target.value)} />
        </fieldset>
        <Button type="submit" disabled={!controls.canAnswer || !objective.trim() || !audience.trim()}>
          {controls.status === "Brief sent" ? controls.status : "Send brief"}
        </Button>
      </form>
    );
  },
});

export function ItemGridCards({ itemIds }: { itemIds: readonly string[] }) {
  const [cards, setCards] = useState<ToolResultItem[] | null>(null);
  const loading = useRef<HTMLDivElement>(null), key = itemIds.join(",");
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
      <div ref={loading} data-testid="genui-item-grid-loading" role="status" className="grid grid-cols-2 gap-stack">
        <span className="sr-only">Loading items…</span>
        {Array.from({ length: new Set(key.split(",")).size }, (_, i) => <span key={i} aria-hidden className="aspect-square rounded-row bg-gray-900 pointer-coarse:mb-12" />)}
        <span aria-hidden className="col-span-full h-4 max-sm:h-11" />
      </div>
    );
  }
  return cards.length ? <div data-testid="genui-item-grid"><ToolResultCards items={cards} label="Items from the agent" /></div> : <p className="text-xs text-muted-foreground">No items found.</p>;
}

export const itemsLabel = (n: number) => (n === 1 ? "1 item" : `${n} items`);
const ItemGrid = defineComponent({
  name: "ItemGrid", description: "Show library items as result cards (item ids only).", props: itemGridProps,
  component: ({ props }) => <div className="grid gap-stack"><PanelHead kind="Made by the agent" title={itemsLabel(new Set(props.itemIds).size)} /><ItemGridCards itemIds={props.itemIds} /></div>,
});

const library = createLibrary({ id: chatLibraryId, components: [Palette, CampaignBriefForm, ItemGrid] });
export default function ChatRenderer({ program, live }: { program: string; live: boolean }) { return <PanelRenderer library={library} program={program} live={live} />; }
