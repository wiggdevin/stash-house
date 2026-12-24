"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { useEffect, useRef, useState } from "react";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { cn } from "@/lib/cn";
import { Player } from "../shared/player";
import { Badge, Button } from "@/ui";
import { CopyButton, DetailShell, displayUrl, domainOf, ExternalLink, KindCard, KitSections, LinkButton, MetaList, PageViewer, Section, sheetDetail, safeHref, SheetShell, viewNumber, viewWriter } from "../shared/ui";

const VARIANT = { "motion-site": "Motion site", section: "Section", "page-template": "Page template", "site-maker": "Site Maker", user: "Template" } as const;

export const SiteTemplateCard = ({ summary, size, inView }: CardProps) =>
  <KindCard summary={summary} size={size} inView={inView} label="Site template" chip={summary.hasPrompt ? "Template + prompt" : "Template"} playable="video" meta={domainOf(summary.sourceUrl) ?? summary.source} />;

function PromptBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="grid grid-cols-1 gap-2">
      <pre data-testid="site-prompt" className={cn("overflow-auto whitespace-pre-wrap rounded-card bg-surface p-4 font-mono text-xs text-foreground", open ? "max-h-[70vh]" : "max-h-48")}>{text}</pre>
      <Button size="sm" variant="quiet" className="w-fit" data-testid="site-prompt-toggle" aria-expanded={open} aria-label={open ? "Collapse prompt" : "Expand prompt"} onClick={() => setOpen((o) => !o)}>{open ? "Collapse" : "Expand"}</Button>
    </div>
  );
}

export function SiteTemplateDetail({ item, part, onPartChange }: DetailProps<"site-template">) {
  const p = item.payload, [page, setPage] = useState(0);
  const motionSrc = p.motion ? displayUrl(p.motion.media) : null;
  const pages = p.pages.map((pg) => ({ label: pg.name, media: pg.media }));
  return (
    <DetailShell kind="site-template" title={item.title} summary={item.summary} label={`Site template · ${VARIANT[p.variant]}`}>
      <div className="flex flex-wrap items-center gap-stack empty:hidden">
        <LinkButton href={safeHref(p.demoUrl)} testId="site-demo" label={`Open ${item.title} demo`}>Open demo</LinkButton>
        {p.tech.length > 0 && <ul data-testid="site-tech" className="flex flex-wrap gap-2">{p.tech.map((t) => <li key={t} className="flex max-w-full"><Badge className="max-w-full truncate">{t}</Badge></li>)}</ul>}
      </div>
      {motionSrc && <Section title="Hero motion" testId="site-motion"><Player src={motionSrc} poster={displayUrl(item.cover?.media ?? null)} title={`${item.title} hero`} defaultLoop defaultMuted testIdPrefix="site-motion-player" /></Section>}
      <Section title={`Pages (${pages.length})`} testId="site-pages">
        <PageViewer pages={pages} index={page} onPage={setPage} testIdPrefix="site" title={item.title} tall />
        {p.pages[page]?.url && <ExternalLink href={p.pages[page]!.url} testId="site-page-url" label={`Open page ${p.pages[page]!.name}`} className="min-w-0 text-sm break-all">{p.pages[page]!.url}</ExternalLink>}
      </Section>
      {p.prompt && <Section title="Build prompt" testId="site-prompt-section" action={<CopyButton text={p.prompt} label="Copy build prompt" testId="site-prompt-copy">Copy prompt</CopyButton>}><PromptBlock text={p.prompt} /></Section>}
      <KitSections prefix="site" palette={p.palette} typefaces={p.typefaces} parts={item.canvas.parts} assets={item.assets} part={part} onPartChange={onPartChange} />
      <MetaList testId="site-meta" rows={[["Scope", p.scope], ["Source folder", p.sourceFolder]]} />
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
        className={cn("min-h-24 flex-1 rounded-grid bg-placeholder", detail === "tiny" ? "min-h-0 overflow-hidden" : "overflow-y-auto")}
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
        <div role="tablist" aria-label="Pages" className="flex flex-wrap gap-2">
          {p.pages.map((pg, i) => <Button key={`${pg.name}-${i}`} size="sm" variant={i === pageIdx ? "primary" : "secondary"} role="tab" data-testid={`site-sheet-page-${i}`} aria-label={`Show page ${pg.name}`} aria-selected={i === pageIdx} onClick={() => onViewChange({ viewPage: i, viewScroll: 0 })}  className="max-w-full"><span className="truncate">{pg.name}</span></Button>)}
        </div>
      )}
      {detail === "full" && <ExternalLink href={p.demoUrl} testId="site-sheet-demo" label={`Open ${item.title} demo`} className="text-sm">Open demo</ExternalLink>}
    </SheetShell>
  );
}
