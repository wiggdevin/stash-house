"use client";
import { useState } from "react";
import type { BrandGuidelineItem, Chapter } from "@stash/schema";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { PartsList, partNamer } from "../shared/assets";
import { FileLink, PageViewer } from "../shared/pages";
import { CardShell, ChapterList, DetailShell, MetaList, PosterTile, Section, SheetShell, Swatches, SwatchStrip, TextTile, TileFooter, TypefaceList } from "../shared/ui";
import { sheetDetail, viewNumber, viewWriter } from "../shared/view";

export function BrandGuidelineCard({ summary, size, inView }: CardProps) {
  if (!summary.cover) {
    return (
      <CardShell summary={summary}>
        <TextTile summary={summary} size={size} label="Brand guideline" meta={summary.typefaces.join(" · ") || null}>
          <SwatchStrip colors={summary.colors} className="h-6 rounded-sm" />
        </TextTile>
      </CardShell>
    );
  }
  return (
    <CardShell summary={summary}>
      <PosterTile summary={summary} inView={inView} chip="Guide" playable="none">
        {summary.colors.length > 0 ? (
          <TileFooter>
            <SwatchStrip colors={summary.colors} />
          </TileFooter>
        ) : null}
      </PosterTile>
    </CardShell>
  );
}

/** Page index for a chapter: exact page-number match first, then the first page at or after it (PRIOR-SAVEE 17). */
export function pageForChapter(item: BrandGuidelineItem, chapter: Chapter): number {
  const pages = item.payload.pages;
  if (chapter.page == null) return -1;
  const exact = pages.findIndex((p) => p.page === chapter.page);
  if (exact >= 0) return exact;
  const after = pages.findIndex((p) => p.page != null && p.page >= chapter.page!);
  return after;
}

export function BrandGuidelineDetail({ item, part, onPartChange }: DetailProps<"brand-guideline">) {
  const p = item.payload;
  const [page, setPage] = useState(0);
  const pages = p.pages.map((pg) => ({ label: pg.page != null ? `${pg.label} · p. ${pg.page}` : pg.label, media: pg.media }));
  const activeChapter = (() => {
    const current = p.pages[page]?.page;
    if (current == null) return null;
    let idx: number | null = null;
    p.chapters.forEach((c, i) => {
      if (c.page != null && c.page <= current) idx = i;
    });
    return idx;
  })();
  return (
    <DetailShell kind="brand-guideline" title={item.title} summary={item.summary} label="Brand guideline">
      <div className="flex flex-wrap items-center gap-2">
        <FileLink media={p.pdf} testId="guideline-pdf" label={`Open ${item.title} PDF`}>
          Open PDF
        </FileLink>
        {p.format ? <span className="text-xs text-muted-foreground">Format: {p.format}</span> : null}
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-8 lg:grid-cols-[minmax(0,1fr)_260px]">
        <Section title="Pages" testId="guideline-pages">
          {pages.length > 0 ? (
            <PageViewer pages={pages} index={page} onPage={setPage} testIdPrefix="guideline" title={item.title} />
          ) : (
            <p className="text-sm text-muted-foreground">No page images captured.</p>
          )}
        </Section>
        {p.chapters.length > 0 ? (
          <Section title="Chapters" testId="guideline-chapters">
            <ChapterList
              chapters={p.chapters}
              activeIndex={activeChapter}
              testIdPrefix="guideline-chapter"
              onPick={(c) => {
                const i = pageForChapter(item, c);
                if (i >= 0) setPage(i);
              }}
            />
          </Section>
        ) : null}
      </div>
      {p.palette.length > 0 ? (
        <Section title="Palette" testId="guideline-palette">
          <Swatches swatches={p.palette} testIdPrefix="guideline-swatch" />
        </Section>
      ) : null}
      {p.typefaces.length > 0 ? (
        <Section title="Typefaces" testId="guideline-typefaces">
          <TypefaceList typefaces={p.typefaces} />
        </Section>
      ) : null}
      {item.canvas.parts.length > 0 ? (
        <Section title="Parts" testId="guideline-parts">
          <PartsList parts={item.canvas.parts} active={part ?? null} onPick={onPartChange} describe={partNamer(item.assets, p.typefaces)} />
        </Section>
      ) : null}
      <MetaList rows={[["Pages", String(p.pages.length)], ["Chapters", p.chapters.length ? String(p.chapters.length) : null]]} />
    </DetailShell>
  );
}

/** Sheet: one page at a time. View key: viewPage (0-based index). */
export function BrandGuidelineSheet({ item, node, screenWidth, onViewChange }: SheetProps<"brand-guideline">) {
  const p = item.payload;
  const detail = sheetDetail(screenWidth);
  const set = viewWriter("brand-guideline", onViewChange);
  const page = viewNumber(node, "viewPage", 0);
  const pages = p.pages.map((pg) => ({ label: pg.label, media: pg.media }));
  return (
    <SheetShell kind="brand-guideline" title={item.title} detail={detail}>
      {detail === "tiny" ? (
        <SwatchStrip colors={p.palette.map((s) => s.hex)} className="h-4 rounded-sm" />
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          <PageViewer
            pages={pages}
            index={page}
            onPage={(i) => set("viewPage", i)}
            testIdPrefix="guideline-sheet"
            title={item.title}
            thumbs={detail === "full"}
          />
        </div>
      )}
    </SheetShell>
  );
}
