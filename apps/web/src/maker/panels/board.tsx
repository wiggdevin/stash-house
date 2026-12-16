"use client";
import { ItemDrop } from "@/maker-canvas/ItemDrop";
import { appPath } from "@stash/schema";
/**
 * Side panel for a free board frame (owner: Maker-A): one-click layouts for the frame's layers, and colour from a
 * palette (the frame's own swatches, or a library palette, design kit or brand guideline). Size and preset live in
 * the canvas inspector above this panel. Writes are @stash/doc maker ops with origin local-user (Cmd+Z undoes them).
 * Lands inside the inspector through InSlot.
 */
import { applyPalette, FRAME_LAYOUTS, frameChildren, layoutFrame, LOCAL, paletteOf, type FrameLayout, type LayerSourceItem } from "@stash/doc";
import { ItemsPageSchema, type ItemSummary } from "@stash/schema";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlignHorizontalSpaceAround, AlignVerticalSpaceAround, Focus, Grid2x2, ImageIcon, Palette } from "lucide-react";
import { useState, type ReactNode } from "react";
import { fetchItem, itemQueryKey } from "@/canvas/CanvasNode";
import { InSlot } from "@/maker-canvas/panel-slot";
import type { MakerPanel, MakerPanelProps } from "../types";

const LAYOUT_UI: Record<FrameLayout, { label: string; icon: ReactNode }> = {
  "stack-vertical": {
    label: "Stack vertically",
    icon: <AlignVerticalSpaceAround className="size-4" aria-hidden />,
  },
  "stack-horizontal": {
    label: "Stack horizontally",
    icon: <AlignHorizontalSpaceAround className="size-4" aria-hidden />,
  },
  grid: { label: "Grid", icon: <Grid2x2 className="size-4" aria-hidden /> },
  center: { label: "Centre", icon: <Focus className="size-4" aria-hidden /> },
  "background-cover": {
    label: "Background cover",
    icon: <ImageIcon className="size-4" aria-hidden />,
  },
};

const PALETTE_KINDS = ["palette", "design-kit", "brand-guideline"] as const;

async function listPalettes(): Promise<ItemSummary[]> {
  const pages = await Promise.all(
    PALETTE_KINDS.map(async (k) => {
      const res = await fetch(appPath(`/api/items?kind=${k}&limit=60`));
      if (!res.ok) throw new Error(`GET /api/items failed: ${res.status}`);
      return ItemsPageSchema.parse(await res.json()).items;
    }),
  );
  return pages.flat();
}

function BoardPanel({ doc, frame }: MakerPanelProps) {
  const qc = useQueryClient();
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  const [paletteId, setPaletteId] = useState("");
  const [dropped, setDropped] = useState<ItemSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const palettes = useQuery({
    queryKey: ["maker-board-palettes"],
    queryFn: listPalettes,
    staleTime: 5 * 60_000,
    retry: 1,
  });
  const kids = frameChildren(doc, frame.id);
  const swatches = kids.flatMap((k) => (k.type === "swatch" ? [k.hex] : []));
  const locked = frame.locked;

  const act = (fn: () => string) => {
    try {
      setNote({ text: fn() });
    } catch (e) {
      setNote({
        text: e instanceof Error ? e.message : String(e),
        error: true,
      });
    }
  };
  const layout = (l: FrameLayout) =>
    act(() => {
      const moved = layoutFrame(doc, frame.id, l, {}, LOCAL);
      return moved.length ? `${LAYOUT_UI[l].label}: ${moved.length} layer${moved.length === 1 ? "" : "s"} placed.` : "No unlocked, visible layers to arrange.";
    });
  const applyColours = (hexes: string[], addSwatches: boolean, from: string) =>
    act(() => {
      const r = applyPalette(doc, frame.id, hexes, { addSwatches }, LOCAL);
      return `Applied ${from}: background ${r.background}, text ${r.text}${r.added.length ? `, ${r.added.length} swatches added` : ""}.`;
    });
  const applyLibrary = async () => {
    if (!paletteId) return;
    setBusy(true);
    try {
      const item = await qc.fetchQuery({
        queryKey: itemQueryKey(paletteId),
        queryFn: () => fetchItem(paletteId),
      });
      if (!item) throw new Error("that palette is no longer in the library");
      const hexes = paletteOf(item as unknown as LayerSourceItem);
      if (!hexes.length) throw new Error(`"${item.title}" has no colours`);
      applyColours(hexes, true, item.title);
    } catch (e) {
      setNote({
        text: e instanceof Error ? e.message : String(e),
        error: true,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <InSlot doc={doc}>
      <section data-testid="maker-board-panel" aria-label="Board" className="flex flex-col gap-2 px-3 py-3">
        <h3 className="text-xs font-medium text-white">Layout</h3>
        <div role="group" aria-label="Layout" className="flex flex-wrap gap-1">
          {FRAME_LAYOUTS.map((l) => (
            <button
              key={l}
              type="button"
              data-testid={`maker-board-layout-${l}`}
              aria-label={LAYOUT_UI[l].label}
              title={LAYOUT_UI[l].label}
              disabled={locked || !kids.length}
              onClick={() => layout(l)}
              className="grid size-8 max-sm:size-11 pointer-coarse:size-11 place-items-center rounded-[10px] bg-gray-900 text-muted-foreground transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] hover:text-foreground disabled:opacity-35"
            >
              {LAYOUT_UI[l].icon}
            </button>
          ))}
        </div>
        <h3 className="pt-1 text-xs font-medium text-white">Colour</h3>
        <button
          type="button"
          data-testid="maker-board-apply-swatches"
          disabled={locked || swatches.length < 1}
          onClick={() => applyColours(swatches, false, "the frame's swatches")}
          className="flex h-8 items-center gap-2 rounded-[10px] bg-gray-900 px-2.5 text-[13px] text-foreground transition-colors duration-100 hover:bg-gray-800 disabled:opacity-35"
        >
          <Palette className="size-4" aria-hidden />
          {swatches.length ? `Use the frame's ${swatches.length} swatch${swatches.length === 1 ? "" : "es"}` : "No swatches in this frame"}
        </button>
        <ItemDrop label="Board palette" onItems={([item, ...others]) => {
          if (!item || others.length || !PALETTE_KINDS.some((kind) => item.kind === kind)) return "Drop one palette, kit or brand guideline.";
          setDropped(item);
          setPaletteId(item.id);
        }}>
          <div className="flex items-center gap-1.5">
            <label htmlFor="maker-board-palette" className="sr-only">
              Library palette
            </label>
            <select
              id="maker-board-palette"
              data-testid="maker-board-palette"
              value={paletteId}
              disabled={locked || (!dropped && !palettes.data?.length)}
              onChange={(e) => setPaletteId(e.target.value)}
              className="h-8 min-w-0 flex-1 appearance-none rounded-[10px] bg-gray-900 px-2 text-[13px] text-foreground disabled:opacity-40"
            >
              {dropped && !palettes.data?.some((p) => p.id === dropped.id) && <option value={dropped.id}>{dropped.title}</option>}
              <option value="">
                {palettes.isLoading
                  ? "Loading palettes…"
                  : palettes.isError
                    ? "Palettes could not load"
                    : palettes.data?.length
                      ? "Library palette…"
                      : "No palettes in the library"}
              </option>
              {palettes.data?.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title}
                </option>
              ))}
            </select>
            <button
              type="button"
              data-testid="maker-board-apply-palette"
              disabled={locked || !paletteId || busy}
              onClick={() => void applyLibrary()}
              className="h-8 shrink-0 rounded-[10px] bg-[#fdfdfd] px-3 text-[13px] font-medium text-[#0e0e0e] transition-opacity duration-100 disabled:opacity-35"
            >
              {busy ? "Applying…" : "Apply"}
            </button>
          </div>
        </ItemDrop>
        {note ? (
          <p
            role={note.error ? "alert" : "status"}
            data-testid="maker-board-note"
            className={"text-[12px] " + (note.error ? "text-[rgb(var(--destructive))]" : "text-muted-foreground")}
          >
            {note.text}
          </p>
        ) : null}
      </section>
    </InSlot>
  );
}

/** Keyed by frame so selecting another board frame starts without the last one's note, pick and busy state (audit 2026-12-15). */
export const Panel: MakerPanel | null = (props) => <BoardPanel key={props.frame.id} {...props} />;
