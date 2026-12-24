"use client";
import { applyPalette, FRAME_LAYOUTS, frameChildren, layoutFrame, LOCAL, paletteOf, type FrameLayout, type LayerSourceItem } from "@stash/doc";
import { appPath, ItemsPageSchema, type ItemSummary } from "@stash/schema";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlignHorizontalSpaceAround, AlignVerticalSpaceAround, Focus, Grid2x2, ImageIcon, Palette, type LucideIcon } from "lucide-react";
import { useState } from "react";
import { fetchItem, itemQueryKey } from "@/canvas/CanvasNode";
import { cn } from "@/lib/cn";
import { ItemDrop } from "@/maker-canvas/ItemDrop";
import { InSlot } from "@/maker-canvas/panel-slot";
import { Button, Field, IconButton } from "@/ui";
import { Group } from "../brand/ui";
import type { MakerPanel, MakerPanelProps } from "../types";

const LAYOUT_UI: Record<FrameLayout, { label: string; icon: LucideIcon }> = {
  "stack-vertical": { label: "Stack vertically", icon: AlignVerticalSpaceAround },
  "stack-horizontal": { label: "Stack horizontally", icon: AlignHorizontalSpaceAround },
  grid: { label: "Grid", icon: Grid2x2 },
  center: { label: "Centre", icon: Focus },
  "background-cover": { label: "Background cover", icon: ImageIcon },
};
const PALETTE_KINDS = ["palette", "design-kit", "brand-guideline"] as const;
const listPalettes = async (): Promise<ItemSummary[]> => (await Promise.all(PALETTE_KINDS.map(async (k) => {
  const res = await fetch(appPath(`/api/items?kind=${k}&limit=60`));
  if (!res.ok) throw new Error(`GET /api/items failed: ${res.status}`);
  return ItemsPageSchema.parse(await res.json()).items;
}))).flat();

function BoardPanel({ doc, frame }: MakerPanelProps) {
  const qc = useQueryClient(), [note, setNote] = useState<{ text: string; error?: boolean } | null>(null), [paletteId, setPaletteId] = useState(""), [dropped, setDropped] = useState<ItemSummary | null>(null), [busy, setBusy] = useState(false);
  const palettes = useQuery({ queryKey: ["maker-board-palettes"], queryFn: listPalettes, staleTime: 5 * 60_000, retry: 1 });
  const kids = frameChildren(doc, frame.id), swatches = kids.flatMap((k) => (k.type === "swatch" ? [k.hex] : [])), locked = frame.locked;
  const act = (fn: () => string) => { try { setNote({ text: fn() }); } catch (e) { setNote({ text: e instanceof Error ? e.message : String(e), error: true }); } };
  const applyColours = (hexes: string[], addSwatches: boolean, from: string) => act(() => { const r = applyPalette(doc, frame.id, hexes, { addSwatches }, LOCAL); return `Applied ${from}: background ${r.background}, text ${r.text}${r.added.length ? `, ${r.added.length} swatches added` : ""}.`; });
  const applyLibrary = async () => {
    if (!paletteId) return;
    setBusy(true);
    try {
      const item = await qc.fetchQuery({ queryKey: itemQueryKey(paletteId), queryFn: () => fetchItem(paletteId) });
      if (!item) throw new Error("that palette is no longer in the library");
      const hexes = paletteOf(item as unknown as LayerSourceItem);
      if (!hexes.length) throw new Error(`"${item.title}" has no colours`);
      applyColours(hexes, true, item.title);
    } catch (e) { setNote({ text: e instanceof Error ? e.message : String(e), error: true }); }
    finally { setBusy(false); }
  };
  return (
    <InSlot doc={doc}>
      <section data-testid="maker-board-panel" aria-label="Board" className="px-3 text-foreground">
        <Group label="Layout" bare>
          <div className="flex flex-wrap gap-1">
            {FRAME_LAYOUTS.map((l) => <IconButton key={l} icon={LAYOUT_UI[l].icon} label={LAYOUT_UI[l].label} data-testid={`maker-board-layout-${l}`} disabled={locked || !kids.length} onClick={() => act(() => { const moved = layoutFrame(doc, frame.id, l, {}, LOCAL); return moved.length ? `${LAYOUT_UI[l].label}: ${moved.length} layer${moved.length === 1 ? "" : "s"} placed.` : "No unlocked, visible layers to arrange."; })} />)}
          </div>
        </Group>
        <Group label="Colour" bare>
          <div className="flex flex-col gap-stack">
            <Button size="sm" variant="secondary" icon={Palette} data-testid="maker-board-apply-swatches" disabled={locked || !swatches.length} onClick={() => applyColours(swatches, false, "the frame's swatches")}>{swatches.length ? `Use the frame's ${swatches.length} swatch${swatches.length === 1 ? "" : "es"}` : "No swatches in this frame"}</Button>
            <ItemDrop label="Board palette" onItems={([item, ...others]) => (!item || others.length || !PALETTE_KINDS.some((k) => item.kind === k) ? "Drop one palette, kit or brand guideline." : (setDropped(item), setPaletteId(item.id)))}>
              <div className="flex items-end gap-2">
                <div className="min-w-0 flex-1">
                  <Field as="select" label="Library palette" id="maker-board-palette" data-testid="maker-board-palette" value={paletteId} disabled={locked || (!dropped && !palettes.data?.length)} onChange={(e) => setPaletteId(e.target.value)} className="truncate">
                    {dropped && !palettes.data?.some((p) => p.id === dropped.id) && <option value={dropped.id}>{dropped.title}</option>}
                    <option value="">{palettes.isLoading ? "Loading palettes…" : palettes.isError ? "Palettes could not load" : palettes.data?.length ? "Choose…" : "No palettes in the library"}</option>
                    {palettes.data?.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
                  </Field>
                </div>
                <Button variant="secondary" data-testid="maker-board-apply-palette" busy={busy || undefined} disabled={!busy && (locked || !paletteId)} onClick={() => void applyLibrary()}>Apply</Button>
              </div>
            </ItemDrop>
          </div>
          {note && <p role={note.error ? "alert" : "status"} data-testid="maker-board-note" className={cn("mt-2 text-xs break-words", note.error ? "text-destructive" : "text-muted-foreground")}>{note.text}</p>}
        </Group>
      </section>
    </InSlot>
  );
}

export const Panel: MakerPanel | null = (props) => <BoardPanel key={props.frame.id} {...props} />;
