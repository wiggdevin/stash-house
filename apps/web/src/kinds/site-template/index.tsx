"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { useEffect, useRef, useState } from "react";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { cn } from "@/lib/cn";
import { PartsList, partNamer } from "../shared/assets";
import { displayUrl, domainOf } from "../shared/media";
import { PageViewer } from "../shared/pages";
import { Player } from "../shared/player";
import { CardShell, Chip, CopyButton, DetailShell, ExternalLink, MetaList, PosterTile, Section, SheetShell, Swatches, TextTile, TypefaceList } from "../shared/ui";
import { sheetDetail, viewNumber, viewWriter } from "../shared/view";

const VARIANT_LABEL = {
  "motion-site": "Motion site",
  section: "Section",
  "page-template": "Page template",
  "site-maker": "Site Maker",
  user: "Template",
} as const;

/** Card: top of the page capture (summary only). Motion sites play their hero when in view. */
export function SiteTemplateCard({ summary, size, inView }: CardProps) {
  if (!summary.cover) {
    return (
      <CardShell summary={summary}>
        <TextTile summary={summary} size={size} label="Site template" meta={domainOf(summary.sourceUrl) ?? summary.source} />
      </CardShell>
    );
  }
  return (
    <CardShell summary={summary}>
      <PosterTile summary={summary} inView={inView} chip={summary.hasPrompt ? "Template + prompt" : "Template"} playable="video" />
    </CardShell>
  );
}

function PromptBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <CopyButton text={text} label="Copy build prompt" testId="site-prompt-copy">Copy prompt</CopyButton>
        <button
          type="button"
          data-testid="site-prompt-toggle"
          aria-expanded={open}
          aria-label={open ? "Collapse prompt" : "Expand prompt"}
          onClick={() => setOpen((o) => !o)}
          className="inline-flex h-7 items-center rounded-md border border-gray-700 bg-gray-800 px-2.5 text-[12px] font-medium text-gray-300 hover:text-white"
        >
          {open ? "Collapse" : "Expand"}
        </button>
        <span className="self-center text-xs text-muted-foreground">{text.length.toLocaleString("en-US")} characters</span>
      </div>
      <pre
        data-testid="site-prompt"
        className={cn("overflow-auto whitespace-pre-wrap rounded-grid bg-gray-900 p-4 font-mono text-xs text-gray-300", open ? "max-h-[70vh]" : "max-h-48")}
      >
        {text}
      </pre>
    </div>
  );
}

export function SiteTemplateDetail({ item, part, onPartChange }: DetailProps<"site-template">) {
  const p = item.payload;
  const [page, setPage] = useState(0);
  const [loop, setLoop] = useState(true);
  const [muted, setMuted] = useState(true);
  const motionSrc = p.motion ? displayUrl(p.motion.media) : null;
  const pages = p.pages.map((pg) => ({ label: pg.name, media: pg.media }));
  return (
    <DetailShell kind="site-template" title={item.title} summary={item.summary} label={`Site template · ${VARIANT_LABEL[p.variant]}`}>
      <div className="flex flex-wrap items-center gap-3">
        <ExternalLink href={p.demoUrl} testId="site-demo" label={`Open ${item.title} demo`} className="text-sm">
          Open demo
        </ExternalLink>
        {p.tech.length > 0 ? (
          <ul data-testid="site-tech" className="flex flex-wrap gap-1.5">
            {p.tech.map((t) => (
              <li key={t}>
                <Chip>{t}</Chip>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {motionSrc ? (
        <Section title="Hero motion" testId="site-motion">
          <Player
            src={motionSrc}
            poster={displayUrl(item.cover?.media ?? null)}
            title={`${item.title} hero`}
            loop={loop}
            muted={muted}
            onLoopChange={setLoop}
            onMutedChange={setMuted}
            testIdPrefix="site-motion-player"
          />
        </Section>
      ) : null}
      <Section title={`Pages (${pages.length})`} testId="site-pages">
        <PageViewer pages={pages} index={page} onPage={setPage} testIdPrefix="site" title={item.title} tall />
        {p.pages[page]?.url ? (
          <ExternalLink href={p.pages[page]!.url} testId="site-page-url" label={`Open page ${p.pages[page]!.name}`} className="text-xs">
            {p.pages[page]!.url}
          </ExternalLink>
        ) : null}
      </Section>
      {p.prompt ? (
        <Section title="Build prompt" testId="site-prompt-section">
          <PromptBlock text={p.prompt} />
        </Section>
      ) : null}
      {p.palette.length > 0 ? (
        <Section title="Palette" testId="site-palette">
          <Swatches swatches={p.palette} testIdPrefix="site-swatch" />
        </Section>
      ) : null}
      {p.typefaces.length > 0 ? (
        <Section title="Typefaces" testId="site-typefaces">
          <TypefaceList typefaces={p.typefaces} />
        </Section>
      ) : null}
      {item.canvas.parts.length > 0 ? (
        <Section title="Parts" testId="site-parts">
          <PartsList parts={item.canvas.parts} active={part ?? null} onPick={onPartChange} describe={partNamer(item.assets, p.typefaces)} />
        </Section>
      ) : null}
      <MetaList testId="site-meta" rows={[["Type", VARIANT_LABEL[p.variant]], ["Scope", p.scope], ["Source folder", p.sourceFolder]]} />
    </DetailShell>
  );
}

/** Sheet: tall scrollable capture inside the node. View keys: viewPage (index), viewScroll (0..1). */
export function SiteTemplateSheet({ item, node, screenWidth, onViewChange }: SheetProps<"site-template">) {
  const p = item.payload;
  const detail = sheetDetail(screenWidth);
  const set = viewWriter("site-template", onViewChange);
  const pageIdx = Math.min(Math.max(0, viewNumber(node, "viewPage", 0)), Math.max(0, p.pages.length - 1));
  const scroll = viewNumber(node, "viewScroll", 0);
  const box = useRef<HTMLDivElement>(null);
  // `last` is the fraction this sheet wrote itself. When the node echoes it back, the box is
  // already there, so the restore is skipped and the user's scroll is not snapped to the rounded value.
  const last = useRef<number | null>(null);
  const shownPage = useRef(-1);
  const page = p.pages[pageIdx];
  const src = page ? displayUrl(page.media.media) : displayUrl(item.cover?.media ?? null);

  const restore = () => {
    const el = box.current;
    if (!el) return;
    const max = el.scrollHeight - el.clientHeight;
    if (max > 0) el.scrollTop = scroll * max;
  };

  useEffect(() => {
    const pageChanged = shownPage.current !== pageIdx;
    shownPage.current = pageIdx;
    if (!pageChanged && last.current === scroll) return;
    last.current = scroll;
    restore();
    // restore reads only refs and `scroll`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scroll, pageIdx]);

  return (
    <SheetShell kind="site-template" title={item.title} detail={detail}>
      <div
        ref={box}
        data-testid="site-sheet-scroll"
        className={cn("min-h-0 flex-1 rounded-grid bg-placeholder", detail === "tiny" ? "overflow-hidden" : "overflow-y-auto")}
        onScroll={(e) => {
          const el = e.currentTarget;
          const max = el.scrollHeight - el.clientHeight;
          if (max <= 0) return;
          const frac = Math.round((el.scrollTop / max) * 100) / 100;
          if (frac !== last.current) {
            const prev = last.current;
            last.current = frac;
            // Refused (a drag is held): show the saved position again, not one that was never saved (C2 review WARN 8).
            if (set("viewScroll", frac) === false) {
              last.current = prev;
              restore();
            }
          }
        }}
      >
        {src ? (
          // eslint-disable-next-line @next/next/no-img-element
          <ScopedImg data-testid="site-sheet-page" src={src} onLoad={restore} alt={page ? `${item.title}: ${page.name}` : item.title} className="block h-auto w-full" />
        ) : null}
      </div>
      {detail === "full" && p.pages.length > 1 ? (
        <div role="tablist" aria-label="Pages" className="flex flex-wrap gap-1.5">
          {p.pages.map((pg, i) => (
            <button
              key={`${pg.name}-${i}`}
              type="button"
              role="tab"
              data-testid={`site-sheet-page-${i}`}
              aria-label={`Show page ${pg.name}`}
              aria-selected={i === pageIdx}
              // One write, so the page and its scroll reset are one undo step (C2 review WARN 7).
              onClick={() => onViewChange({ viewPage: i, viewScroll: 0 })}
              className={cn(
                "inline-flex h-7 items-center rounded-md border px-2.5 text-[12px] font-medium",
                i === pageIdx ? "border-gray-400 bg-gray-700 text-white" : "border-gray-700 bg-gray-800 text-gray-300",
              )}
            >
              {pg.name}
            </button>
          ))}
        </div>
      ) : null}
      {detail === "full" ? (
        <ExternalLink href={p.demoUrl} testId="site-sheet-demo" label={`Open ${item.title} demo`} className="text-xs">
          Open demo
        </ExternalLink>
      ) : null}
    </SheetShell>
  );
}
