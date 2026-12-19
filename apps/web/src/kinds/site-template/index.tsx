"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { useEffect, useRef, useState } from "react";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { cn } from "@/lib/cn";
import { Player } from "../shared/player";
import { Chip, CHIP_CLS, chipToggleCls, CopyButton, DetailShell, displayUrl, domainOf, ExternalLink, KindCard, KitSections, MetaList, PageViewer, Section, sheetDetail, SheetShell, viewNumber, viewWriter } from "../shared/ui";

const VARIANT = { "motion-site": "Motion site", section: "Section", "page-template": "Page template", "site-maker": "Site Maker", user: "Template" } as const;

export const SiteTemplateCard = ({ summary, size, inView }: CardProps) =>
  <KindCard summary={summary} size={size} inView={inView} label="Site template" chip={summary.hasPrompt ? "Template + prompt" : "Template"} playable="video" meta={domainOf(summary.sourceUrl) ?? summary.source} />;

function PromptBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <CopyButton text={text} label="Copy build prompt" testId="site-prompt-copy">Copy prompt</CopyButton>
        <button type="button" data-testid="site-prompt-toggle" aria-expanded={open} aria-label={open ? "Collapse prompt" : "Expand prompt"} onClick={() => setOpen((o) => !o)} className={`${CHIP_CLS} hover:text-white`}>{open ? "Collapse" : "Expand"}</button>
        <span className="self-center text-xs text-muted-foreground">{text.length.toLocaleString("en-US")} characters</span>
      </div>
      <pre data-testid="site-prompt" className={cn("overflow-auto whitespace-pre-wrap rounded-grid bg-gray-900 p-4 font-mono text-xs text-gray-300", open ? "max-h-[70vh]" : "max-h-48")}>{text}</pre>
    </div>
  );
}

export function SiteTemplateDetail({ item, part, onPartChange }: DetailProps<"site-template">) {
  const p = item.payload, [page, setPage] = useState(0);
  const motionSrc = p.motion ? displayUrl(p.motion.media) : null;
  const pages = p.pages.map((pg) => ({ label: pg.name, media: pg.media }));
  return (
    <DetailShell kind="site-template" title={item.title} summary={item.summary} label={`Site template · ${VARIANT[p.variant]}`}>
      <div className="flex flex-wrap items-center gap-3">
        <ExternalLink href={p.demoUrl} testId="site-demo" label={`Open ${item.title} demo`} className="text-sm">Open demo</ExternalLink>
        {p.tech.length > 0 && <ul data-testid="site-tech" className="flex flex-wrap gap-1.5">{p.tech.map((t) => <li key={t}><Chip>{t}</Chip></li>)}</ul>}
      </div>
      {motionSrc && <Section title="Hero motion" testId="site-motion"><Player src={motionSrc} poster={displayUrl(item.cover?.media ?? null)} title={`${item.title} hero`} defaultLoop defaultMuted testIdPrefix="site-motion-player" /></Section>}
      <Section title={`Pages (${pages.length})`} testId="site-pages">
        <PageViewer pages={pages} index={page} onPage={setPage} testIdPrefix="site" title={item.title} tall />
        {p.pages[page]?.url && <ExternalLink href={p.pages[page]!.url} testId="site-page-url" label={`Open page ${p.pages[page]!.name}`} className="text-xs">{p.pages[page]!.url}</ExternalLink>}
      </Section>
      {p.prompt && <Section title="Build prompt" testId="site-prompt-section"><PromptBlock text={p.prompt} /></Section>}
      <KitSections prefix="site" palette={p.palette} typefaces={p.typefaces} parts={item.canvas.parts} assets={item.assets} part={part} onPartChange={onPartChange} />
      <MetaList testId="site-meta" rows={[["Type", VARIANT[p.variant]], ["Scope", p.scope], ["Source folder", p.sourceFolder]]} />
    </DetailShell>
  );
}

export function SiteTemplateSheet({ item, node, screenWidth, onViewChange }: SheetProps<"site-template">) {
  const p = item.payload, detail = sheetDetail(screenWidth), set = viewWriter("site-template", onViewChange);
  const pageIdx = Math.min(Math.max(0, viewNumber(node, "viewPage", 0)), Math.max(0, p.pages.length - 1));
  const scroll = viewNumber(node, "viewScroll", 0);
  const box = useRef<HTMLDivElement>(null), last = useRef<number | null>(null), shownPage = useRef(-1);
  const page = p.pages[pageIdx], src = page ? displayUrl(page.media.media) : displayUrl(item.cover?.media ?? null);

  const restore = () => { const el = box.current; if (!el) return; const max = el.scrollHeight - el.clientHeight; if (max > 0) el.scrollTop = scroll * max; };
  useEffect(() => {
    const pageChanged = shownPage.current !== pageIdx;
    shownPage.current = pageIdx;
    if (!pageChanged && last.current === scroll) return;
    last.current = scroll;
    restore();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scroll, pageIdx]);

  return (
    <SheetShell kind="site-template" title={item.title} detail={detail}>
      <div
        ref={box} data-testid="site-sheet-scroll"
        className={cn("min-h-0 flex-1 rounded-grid bg-placeholder", detail === "tiny" ? "overflow-hidden" : "overflow-y-auto")}
        onScroll={(e) => {
          const el = e.currentTarget, max = el.scrollHeight - el.clientHeight;
          if (max <= 0) return;
          const frac = Math.round((el.scrollTop / max) * 100) / 100;
          if (frac !== last.current) { const prev = last.current; last.current = frac; if (set("viewScroll", frac) === false) { last.current = prev; restore(); } }
        }}
      >
        {src && <ScopedImg data-testid="site-sheet-page" src={src} onLoad={restore} alt={page ? `${item.title}: ${page.name}` : item.title} className="block h-auto w-full" />}
      </div>
      {detail === "full" && p.pages.length > 1 && (
        <div role="tablist" aria-label="Pages" className="flex flex-wrap gap-1.5">
          {p.pages.map((pg, i) => <button key={`${pg.name}-${i}`} type="button" role="tab" data-testid={`site-sheet-page-${i}`} aria-label={`Show page ${pg.name}`} aria-selected={i === pageIdx} onClick={() => onViewChange({ viewPage: i, viewScroll: 0 })} className={chipToggleCls(i === pageIdx)}>{pg.name}</button>)}
        </div>
      )}
      {detail === "full" && <ExternalLink href={p.demoUrl} testId="site-sheet-demo" label={`Open ${item.title} demo`} className="text-xs">Open demo</ExternalLink>}
    </SheetShell>
  );
}
