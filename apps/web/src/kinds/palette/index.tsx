"use client";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { CardShell, CopyButton, DetailShell, ratioOf, Section, sheetDetail, SheetShell, Swatches, TextTile, TileFooter } from "../shared/ui";

export function PaletteCard({ summary, size }: CardProps) {
  if (!summary.colors.length) return <CardShell summary={summary}><TextTile summary={summary} size={size} label="Palette" /></CardShell>;
  return (
    <CardShell summary={summary} className="bg-gray-900">
      <div className="relative flex h-full w-full" style={{ aspectRatio: ratioOf(summary.cover?.width, summary.cover?.height) }}>
        {summary.colors.slice(0, 10).map((c, i) => <span key={`${c}-${i}`} aria-hidden data-testid="palette-card-band" className="h-full flex-1" style={{ backgroundColor: c }} />)}
        <TileFooter className="flex items-center justify-between gap-2 bg-gray-900/85 px-3 py-2 backdrop-blur-xs">
          <figcaption className="truncate text-sm text-white">{summary.title}</figcaption>
          {size !== "small" && <span className="shrink-0 text-xs text-muted-foreground">{summary.colors.length}</span>}
        </TileFooter>
      </div>
    </CardShell>
  );
}

export function PaletteDetail({ item }: DetailProps<"palette">) {
  const sw = item.payload.swatches;
  return (
    <DetailShell kind="palette" title={item.title} summary={item.summary} label="Palette">
      <div aria-hidden className="flex h-40 w-full overflow-hidden rounded-grid">{sw.map((s, i) => <span key={`${s.hex}-${i}`} className="h-full flex-1" style={{ backgroundColor: s.hex }} />)}</div>
      <Section title={`Swatches (${sw.length})`} testId="palette-swatches" action={<CopyButton text={sw.map((s) => s.hex.toUpperCase()).join(", ")} label="Copy all hex values" testId="palette-copy-all">Copy all</CopyButton>}>
        <Swatches swatches={sw} testIdPrefix="palette-swatch" />
      </Section>
    </DetailShell>
  );
}

export function PaletteSheet({ item, screenWidth }: SheetProps<"palette">) {
  const detail = sheetDetail(screenWidth), sw = item.payload.swatches;
  return (
    <SheetShell kind="palette" title={item.title} detail={detail}>
      {detail === "full" ? <Swatches swatches={sw} testIdPrefix="palette-sheet-swatch" compact /> : (
        <div aria-hidden className="flex min-h-0 w-full flex-1 overflow-hidden rounded-grid">{sw.map((s, i) => <span key={`${s.hex}-${i}`} className="h-full min-h-6 flex-1" style={{ backgroundColor: s.hex }} />)}</div>
      )}
    </SheetShell>
  );
}
