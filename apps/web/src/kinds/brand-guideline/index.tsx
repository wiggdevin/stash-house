"use client";
import { useState } from "react";
import type { BrandGuidelineItem, Chapter } from "@stash/schema";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { ChapterList, DetailShell, FileLink, KindCard, KitSections, MetaList, PageViewer, Section, sheetDetail, SheetShell, SwatchStrip, TileFooter, viewNumber, viewWriter } from "../shared/ui";

export const BrandGuidelineCard = ({ summary, size, inView }: CardProps) => (
  <KindCard summary={summary} size={size} inView={inView} label="Brand guideline" chip="Guide" meta={summary.typefaces.join(" · ") || null} textChildren={<SwatchStrip colors={summary.colors} className="h-6 rounded-sm" />} posterChildren={summary.colors.length > 0 ? <TileFooter><SwatchStrip colors={summary.colors} /></TileFooter> : null} />
);

function pageForChapter(item: BrandGuidelineItem, chapter: Chapter): number {
  if (chapter.page == null) return -1;
  const pages = item.payload.pages, exact = pages.findIndex((p) => p.page === chapter.page);
  return exact >= 0 ? exact : pages.findIndex((p) => p.page != null && p.page >= chapter.page!);
}

export function BrandGuidelineDetail({ item, part, onPartChange }: DetailProps<"brand-guideline">) {
  const p = item.payload;
  const [page, setPage] = useState(0);
  const pages = p.pages.map((pg) => ({ label: pg.page != null ? `${pg.label} · p. ${pg.page}` : pg.label, media: pg.media }));
  const currentPage = p.pages[page]?.page;
  let activeChapter: number | null = null;
  if (currentPage != null) p.chapters.forEach((c, i) => { if (c.page != null && c.page <= currentPage) activeChapter = i; });
  return (
    <DetailShell kind="brand-guideline" title={item.title} summary={item.summary} label="Brand guideline">
      <div className="flex flex-wrap items-center gap-2">
        <FileLink media={p.pdf} testId="guideline-pdf" label={`Open ${item.title} PDF`}>Open PDF</FileLink>
        {p.format && <span className="text-xs text-muted-foreground">Format: {p.format}</span>}
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-8 lg:grid-cols-[minmax(0,1fr)_260px]">
        <Section title="Pages" testId="guideline-pages">
          {pages.length > 0 ? <PageViewer pages={pages} index={page} onPage={setPage} testIdPrefix="guideline" title={item.title} /> : <p className="text-sm text-muted-foreground">No page images captured.</p>}
        </Section>
        {p.chapters.length > 0 && (
          <Section title="Chapters" testId="guideline-chapters">
            <ChapterList chapters={p.chapters} activeIndex={activeChapter} testIdPrefix="guideline-chapter" onPick={(c) => { const i = pageForChapter(item, c); if (i >= 0) setPage(i); }} />
          </Section>
        )}
      </div>
      <KitSections prefix="guideline" palette={p.palette} typefaces={p.typefaces} parts={item.canvas.parts} assets={item.assets} part={part} onPartChange={onPartChange} />
      <MetaList rows={[["Pages", String(p.pages.length)], ["Chapters", p.chapters.length ? String(p.chapters.length) : null]]} />
    </DetailShell>
  );
}

export function BrandGuidelineSheet({ item, node, screenWidth, onViewChange }: SheetProps<"brand-guideline">) {
  const p = item.payload, detail = sheetDetail(screenWidth), set = viewWriter("brand-guideline", onViewChange);
  return (
    <SheetShell kind="brand-guideline" title={item.title} detail={detail}>
      {detail === "tiny" ? <SwatchStrip colors={p.palette.map((s) => s.hex)} className="h-4 rounded-sm" /> : (
        <div className="min-h-0 flex-1 overflow-auto">
          <PageViewer pages={p.pages.map((pg) => ({ label: pg.label, media: pg.media }))} index={viewNumber(node, "viewPage", 0)} onPage={(i) => set("viewPage", i)} testIdPrefix="guideline-sheet" title={item.title} thumbs={detail === "full"} />
        </div>
      )}
    </SheetShell>
  );
}
