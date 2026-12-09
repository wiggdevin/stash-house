"use client";
import { appPath } from "@stash/schema";
/**
 * The `direction` library v1: one `Direction` panel in the same family as the chat library's panels (gray-900 card,
 * 11px label, off-white primary) laid out like a specimen sheet: a contiguous palette strip with the hex under each band,
 * a type specimen set in the real library font file, the structure, and the references as result cards. Apply puts
 * the palette on the selected frame through the existing `apply_palette` intent (a `local-user` doc op).
 *
 * Only hexes and the structure slug come from the source. Titles and covers come from GET /api/items/:id
 * (ItemGridCards), the font from the item's own files (FontFaces): nothing visual is taken from third-party text.
 */
import { createLibrary, defineComponent, Renderer } from "@openuidev/react-lang";
import { usePanelErrors } from "@/genui/PanelBoundary";
import { ItemResponseSchema, type FontFamilyItem } from "@stash/schema";
import { useContext, useEffect, useState } from "react";
import { FontFaces, fontStack } from "@/kinds/font-family/font-face";
import { PanelControls } from "../../host";
import { PANEL_BUTTON, PANEL_LABEL } from "../panel-ui";
import { ItemGridCards } from "../chat/library";
import { directionLibraryId, directionPanelProps, structureLabel } from "./source";

/** The panel's primary action: the chat library's button (DESIGN.md primary `#fdfdfd` / `#0e0e0e`). */
const button = PANEL_BUTTON;
const rubric = "text-[10px] leading-3 font-medium tracking-[.08em] text-gray-500 uppercase";

export function PaletteStrip({ swatches }: { swatches: readonly string[] }) {
  if (!swatches.length) return <p className="text-xs text-muted-foreground">These references carry no colours.</p>;
  return (
    // One contiguous strip in equal columns (most used first), each hex set under its band so it is never cut.
    // A hairline ring on each band keeps near-black and near-white bands visible on the dark card.
    <ul aria-label="Palette colours" data-testid="direction-palette" className="grid gap-y-1.5" style={{ gridTemplateColumns: `repeat(${swatches.length}, minmax(0, 1fr))` }}>
      {swatches.map((hex) => (
        <li key={hex} data-testid="direction-swatch" title={hex} className="group grid min-w-0 gap-1.5">
          <span
            aria-hidden
            data-testid="direction-band"
            className="h-12 shadow-[inset_0_0_0_1px_rgb(255_255_255/.08)] group-first:rounded-l-md group-last:rounded-r-md"
            style={{ backgroundColor: hex }}
          />
          <span className="overflow-hidden font-mono text-[10px] leading-3 tracking-tight whitespace-nowrap text-gray-400 uppercase">{hex}</span>
        </li>
      ))}
    </ul>
  );
}

type FontState = { status: "loading" } | { status: "ready"; item: FontFamilyItem } | { status: "none" };

export function TypeSpecimen({ fontItemId }: { fontItemId: string | null }) {
  const [font, setFont] = useState<FontState>(fontItemId ? { status: "loading" } : { status: "none" });
  useEffect(() => {
    if (!fontItemId) return setFont({ status: "none" });
    const c = new AbortController();
    setFont({ status: "loading" });
    fetch(appPath(`/api/items/${encodeURIComponent(fontItemId)}`), { signal: c.signal })
      .then(async (res) => {
        const parsed = res.ok ? ItemResponseSchema.safeParse(await res.json()) : null;
        const item = parsed?.success ? parsed.data.item : null;
        if (!c.signal.aborted) setFont(item?.kind === "font-family" && item.payload.files.length ? { status: "ready", item: item as FontFamilyItem } : { status: "none" });
      })
      .catch(() => {
        if (!c.signal.aborted) setFont({ status: "none" });
      });
    return () => c.abort();
  }, [fontItemId]);

  const item = font.status === "ready" ? font.item : null;
  const family = item ? item.payload.family : "Inter Variable";
  const stack = item ? fontStack(item) : "var(--font-sans, 'Inter Variable'), sans-serif";
  const styles = item ? [...new Set(item.payload.files.map((f) => f.label))].slice(0, 4).join(" · ") : "System stack: no library font in these references";
  return (
    <figure data-testid="direction-specimen" data-font={item ? item.id : "system"} aria-busy={font.status === "loading"} className="grid grid-cols-[auto_1fr] items-end gap-x-3 gap-y-1">
      {item ? <FontFaces item={item} /> : null}
      <span aria-hidden className="row-span-2 text-[52px] leading-[.82] tracking-[-.03em] text-white" style={{ fontFamily: stack }}>
        Aa
      </span>
      <figcaption className="min-w-0 truncate text-[13px] leading-4 font-medium text-white">{font.status === "loading" ? "Loading font…" : family}</figcaption>
      <span className="min-w-0 truncate text-[11px] leading-4 text-gray-400">{styles}</span>
      <p className="col-span-2 mt-2 line-clamp-2 text-[17px] leading-[1.2] tracking-[-.01em] text-gray-200" style={{ fontFamily: stack }}>
        Sphinx of black quartz, judge my vow. 0123456789
      </p>
    </figure>
  );
}

const Direction = defineComponent({
  name: "Direction",
  description: "A design direction from chosen references: palette, type, structure and the references.",
  props: directionPanelProps,
  component: function DirectionCard({ props }) {
    const controls = useContext(PanelControls);
    const applied = controls.status === "Palette applied";
    return (
      <div data-testid="direction-panel" data-structure={props.structure} className="grid gap-4">
        <header className="grid gap-0.5">
          <p data-testid="genui-made-by" className={PANEL_LABEL}>Direction from your references</p>
          <h3 className="text-[15px] leading-5 font-medium tracking-[-.01em] text-white">{props.title}</h3>
        </header>
        <section aria-label="Palette" className="grid gap-1.5">
          <h4 className={rubric}>Palette</h4>
          <PaletteStrip swatches={props.palette} />
        </section>
        <section aria-label="Type" className="grid gap-1.5 border-t border-gray-800 pt-3">
          <h4 className={rubric}>Type</h4>
          <TypeSpecimen fontItemId={props.fontItemId || null} />
        </section>
        <section aria-label="Structure" className="flex items-baseline justify-between gap-3 border-t border-gray-800 pt-3">
          <h4 className={rubric}>Structure</h4>
          <span data-testid="direction-structure" className="text-[13px] leading-4 text-gray-200">{structureLabel(props.structure)}</span>
        </section>
        <section aria-label="References" className="grid gap-1.5 border-t border-gray-800 pt-3">
          <h4 className={rubric}>References · {props.referenceIds.length}</h4>
          <ItemGridCards itemIds={props.referenceIds} />
        </section>
        <button
          type="button"
          data-testid="direction-apply"
          className={button}
          disabled={!controls.canApply || !props.palette.length}
          onClick={() => controls.act({ kind: "apply_palette", swatches: props.palette })}
        >
          {applied ? controls.status : (controls.applyLabel ?? "Apply palette to selected frame")}
        </button>
      </div>
    );
  },
});

const library = createLibrary({ id: directionLibraryId, components: [Direction] });

export default function DirectionRenderer({ program }: { program: string }) {
  const onError = usePanelErrors();
  return <Renderer library={library} response={program} isStreaming={false} publishObservability={false} onError={onError} />;
}
