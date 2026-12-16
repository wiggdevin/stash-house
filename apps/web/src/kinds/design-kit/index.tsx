"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { useState } from "react";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { AssetGrid, PartsList, partNamer } from "../shared/assets";
import { displayUrl } from "../shared/media";
import { Player } from "../shared/player";
import { CardShell, CopyButton, DetailShell, MetaList, PosterTile, Section, SheetShell, Swatches, SwatchStrip, TextTile, TileFooter, TypefaceList } from "../shared/ui";
import { sheetDetail } from "../shared/view";
import { KitSpecimen } from "./specimen";

const VARIANT_LABEL = { "style-system": "Style system", identity: "Identity", bento: "Bento", collection: "Collection" } as const;

/** Card: cover with a palette strip and type names (summary only). */
export function DesignKitCard({ summary, size, inView }: CardProps) {
  const type = summary.typefaces.slice(0, 2).join(" · ");
  if (!summary.cover) {
    return (
      <CardShell summary={summary}>
        <TextTile summary={summary} size={size} label="Design kit" meta={type || null}>
          <SwatchStrip colors={summary.colors} className="h-6 rounded-sm" />
        </TextTile>
      </CardShell>
    );
  }
  return (
    <CardShell summary={summary}>
      <PosterTile summary={summary} inView={inView} chip={summary.playable ? "Kit" : null} playable="video">
        {summary.colors.length > 0 ? (
          <TileFooter>
            <SwatchStrip colors={summary.colors} />
          </TileFooter>
        ) : null}
      </PosterTile>
      {type ? <figcaption className="sr-only">{type}</figcaption> : null}
    </CardShell>
  );
}

export function DesignKitDetail({ item, part, onPartChange }: DetailProps<"design-kit">) {
  const p = item.payload;
  const [loop, setLoop] = useState(false);
  const [muted, setMuted] = useState(true);
  const filmSrc = p.film ? displayUrl(p.film.media) : null;
  return (
    <DetailShell kind="design-kit" title={item.title} summary={item.summary} label={`Design kit · ${VARIANT_LABEL[p.variant]}`}>
      <KitSpecimen title={item.title} payload={p} />
      <Section title="Parts" testId="kit-parts-section">
        <p className="text-xs text-muted-foreground">
          {item.canvas.explodable ? "Explodes into these parts on the canvas." : "Parts of this kit."}
        </p>
        <PartsList parts={item.canvas.parts} active={part ?? null} onPick={onPartChange} describe={partNamer(item.assets, p.typefaces)} />
      </Section>
      {filmSrc ? (
        <Section title="Film" testId="kit-film">
          <Player
            src={filmSrc}
            poster={displayUrl(item.cover?.media ?? null)}
            title={`${item.title} film`}
            chapters={p.chapters}
            loop={loop}
            muted={muted}
            onLoopChange={setLoop}
            onMutedChange={setMuted}
            testIdPrefix="kit-film-player"
          />
        </Section>
      ) : null}
      {p.palette.length > 0 ? (
        <Section title="Palette" testId="kit-palette">
          <Swatches swatches={p.palette} testIdPrefix="kit-swatch" />
        </Section>
      ) : null}
      {p.typefaces.length > 0 ? (
        <Section title="Typefaces" testId="kit-typefaces">
          <TypefaceList typefaces={p.typefaces} />
        </Section>
      ) : null}
      {p.tokens.length > 0 ? (
        <Section title="Tokens" testId="kit-tokens">
          <ul className="divide-y divide-gray-800 rounded-grid bg-gray-900 font-mono text-xs">
            {p.tokens.map((t, i) => (
              <li key={`${t.token}-${i}`} className="flex items-center gap-4 px-4 py-2">
                <span className="min-w-0 flex-1 truncate text-gray-300">{t.token}</span>
                <span className="min-w-0 flex-1 truncate text-white">{t.value}</span>
                <CopyButton text={`${t.token}: ${t.value}`} label={`Copy token ${t.token}`} testId={`kit-token-copy-${i}`} />
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      {p.members.length > 0 ? (
        <Section title="Members" testId="kit-members">
          <MetaList rows={p.members.map((m, i) => [`${m.role} ${i + 1}`, `${m.ref.itemId}${m.ref.part ? ` · ${m.ref.part}` : ""}${m.note ? ` — ${m.note}` : ""}`])} />
        </Section>
      ) : null}
      {item.assets.length > 0 ? (
        <Section title={`Assets (${item.assets.length})`} testId="kit-assets">
          <AssetGrid assets={item.assets} testId="kit-asset-grid" onSelect={onPartChange ? (i) => onPartChange(`assets[${i}]`) : undefined} />
        </Section>
      ) : null}
    </DetailShell>
  );
}

/** Sheet: cover, palette and type names; parts count for exploding. No view keys. */
export function DesignKitSheet({ item, screenWidth }: SheetProps<"design-kit">) {
  const p = item.payload;
  const detail = sheetDetail(screenWidth);
  const cover = displayUrl(item.cover?.media ?? null);
  return (
    <SheetShell kind="design-kit" title={item.title} detail={detail}>
      {cover ? (
        // eslint-disable-next-line @next/next/no-img-element
        <ScopedImg data-testid="kit-sheet-cover" src={cover} alt={item.title} className="min-h-0 w-full flex-1 rounded-grid object-cover" />
      ) : null}
      <SwatchStrip colors={p.palette.map((s) => s.hex)} className="h-4 rounded-sm" />
      {detail !== "tiny" && p.typefaces.length > 0 ? (
        <p className="truncate text-xs text-muted-foreground">{p.typefaces.map((t) => t.name).join(" · ")}</p>
      ) : null}
      {detail === "full" ? (
        <>
          <Swatches swatches={p.palette.slice(0, 8)} testIdPrefix="kit-sheet-swatch" compact />
          <PartsList parts={item.canvas.parts} describe={partNamer(item.assets, p.typefaces)} />
        </>
      ) : null}
    </SheetShell>
  );
}
