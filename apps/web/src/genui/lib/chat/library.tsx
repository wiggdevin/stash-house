"use client";

import { appPath } from "@stash/schema";
import { createLibrary, defineComponent, Renderer } from "@openuidev/react-lang";
import { usePanelErrors } from "@/genui/PanelBoundary";
import { ItemResponseSchema, type ToolResultItem } from "@stash/schema";
import { useContext, useEffect, useRef, useState } from "react";
import { ToolResultCards } from "@/agent-ui/thread/actions";
import { useResultColumns } from "@/agent-ui/thread/ResultCards";
import { summaryFromItem } from "@/canvas/summary";
import { PanelControls } from "../../host";
import { PANEL_BUTTON, PANEL_LABEL } from "../panel-ui";
import { campaignProps, chatLibraryId, itemGridProps, paletteProps } from "./source";

export { itemGridProps };

/** The panel's one primary action: off-white with dark text (DESIGN.md primary `#fdfdfd` / `#0e0e0e`; review WARN 14). */
const button = PANEL_BUTTON;
const input = "w-full min-w-0 rounded-lg border border-gray-800 bg-gray-950 px-3 py-2 text-sm text-white";

/** "Made by the agent · {title}" at 11px: a generated panel says what made it (review WARN 14). */
const Label = ({ title }: { title: string }) => (
  <h3 data-testid="genui-made-by" className={PANEL_LABEL}>
    Made by the agent · <span className="text-gray-200">{title}</span>
  </h3>
);
const Palette = defineComponent({
  name: "Palette",
  description: "Preview colours and apply them to the selected frame.",
  props: paletteProps,
  component: function PaletteCard({ props }) {
    const controls = useContext(PanelControls);
    return <>
      <Label title={props.title} />
      {/* Each swatch has a hairline ring (dark ones stay visible on the panel) and its hex under it. */}
      <ul aria-label="Palette colours" className="my-3 grid grid-flow-col auto-cols-fr gap-1.5">
        {props.swatches.map((hex, i) => (
          <li key={i} className="flex min-w-0 flex-col gap-1" title={hex}>
            <span data-testid="genui-swatch" className="h-10 rounded-md shadow-[inset_0_0_0_1px_rgb(255_255_255/.12)]" style={{ backgroundColor: hex }} />
            <span className="truncate font-mono text-[10px] leading-3 text-gray-400 uppercase">{hex}</span>
          </li>
        ))}
      </ul>
      <button type="button" className={button} disabled={!controls.canApply} onClick={() => controls.act({ kind: "apply_palette", swatches: props.swatches })}>
        {controls.status === "Palette applied" ? controls.status : (controls.applyLabel ?? "Apply to selected frame")}
      </button>
    </>;
  },
});
const CampaignBriefForm = defineComponent({
  name: "CampaignBriefForm",
  description: "Ask the person for the campaign objective and audience.",
  props: campaignProps,
  component: function BriefCard({ props }) {
    const controls = useContext(PanelControls);
    // A pinned panel keeps the sent brief in its state: the inputs start from it after a remount.
    const [objective, setObjective] = useState(controls.brief?.objective ?? "");
    const [audience, setAudience] = useState(controls.brief?.audience ?? "");
    return <form onSubmit={(event) => {
      event.preventDefault();
      if (controls.canAnswer) controls.act({ kind: "answer", objective, audience });
    }}>
      <Label title={props.title} />
      {/* min-w-0: a fieldset is min-content wide by default, which clipped the inputs (review WARN 14). */}
      <fieldset disabled={!controls.canAnswer} className="my-3 grid min-w-0 gap-2 text-xs text-muted-foreground">
        <label className="flex min-w-0 flex-col gap-1">Campaign objective<input className={input} maxLength={500} required value={objective} onChange={e => setObjective(e.target.value)} /></label>
        <label className="flex min-w-0 flex-col gap-1">Audience<input className={input} maxLength={500} required value={audience} onChange={e => setAudience(e.target.value)} /></label>
      </fieldset>
      <button type="submit" className={button} disabled={!controls.canAnswer || !objective.trim() || !audience.trim()}>
        {controls.status === "Brief sent" ? controls.status : "Send brief"}
      </button>
    </form>;
  },
});

/**
 * The thread's result cards, one per item that resolves (slice 1Y: one component for panels and the thread). Through
 * ToolResultCards (slice 2G) they get the same roving grid, Place, Open, Save, Place all and Save to board.
 */
export function ItemGridCards({ itemIds }: { itemIds: readonly string[] }) {
  const [cards, setCards] = useState<ToolResultItem[] | null>(null);
  const loading = useRef<HTMLDivElement>(null);
  const cols = useResultColumns(loading, cards === null);
  const key = itemIds.join(",");
  useEffect(() => {
    const c = new AbortController();
    Promise.all(
      [...new Set(key.split(","))].map(async (id): Promise<ToolResultItem | null> => {
        try {
          const res = await fetch(appPath(`/api/items/${encodeURIComponent(id)}`), { signal: c.signal });
          const parsed = res.ok ? ItemResponseSchema.safeParse(await res.json()) : null;
          if (!parsed?.success) return null;
          const s = summaryFromItem(parsed.data.item);
          return { itemId: s.id, title: s.title, cover: s.cover?.media ?? null };
        } catch {
          return null;
        }
      }),
    ).then((got) => {
      if (!c.signal.aborted) setCards(got.filter((x): x is ToolResultItem => !!x));
    });
    return () => c.abort();
  }, [key]);
  if (!cards) {
    // Placeholder tiles in the cards' own grid, so the panel keeps its height when they arrive (review design/2y WARN 9).
    const n = new Set(key.split(",")).size;
    return (
      <div ref={loading} data-testid="genui-item-grid-loading" role="status" className={cols === 2 ? "grid grid-cols-2 gap-2" : "grid grid-cols-3 gap-2"}>
        <span className="sr-only">Loading items…</span>
        {/* Same columns as the cards; on touch each tile keeps room for the card's 48px action row (BLOCK 2). */}
        {Array.from({ length: n }, (_, i) => (
          <span key={i} aria-hidden className="aspect-square rounded-md bg-gray-900 pointer-coarse:mb-12" />
        ))}
        {/* Room for the "Place all · Save to board" row under the cards. */}
        <span aria-hidden className="col-span-full h-4 max-sm:h-11" />
      </div>
    );
  }
  if (!cards.length) return <p className="text-xs text-muted-foreground">No items found.</p>;
  return (
    <div data-testid="genui-item-grid">
      <ToolResultCards items={cards} label="Items from the agent" />
    </div>
  );
}

/** "1 item", "4 items". */
export const itemsLabel = (n: number) => (n === 1 ? "1 item" : `${n} items`);

const ItemGrid = defineComponent({
  name: "ItemGrid",
  description: "Show library items as result cards (item ids only).",
  props: itemGridProps,
  component: function ItemGridCard({ props }) {
    // The shared panel label (review design/2y WARN 10).
    return <>
      <Label title={itemsLabel(new Set(props.itemIds).size)} />
      <div className="mt-2"><ItemGridCards itemIds={props.itemIds} /></div>
    </>;
  },
});

const library = createLibrary({ id: chatLibraryId, components: [Palette, CampaignBriefForm, ItemGrid] });

export default function ChatRenderer({ program, live }: { program: string; live: boolean }) {
  const onError = usePanelErrors();
  return <Renderer library={library} response={program} isStreaming={live} publishObservability={false} onError={onError} />;
}
