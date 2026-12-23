"use client";
import { NearColorSchema, type StashItem } from "@stash/schema";
import { ArrowUpRight } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { KIND_RENDERERS } from "@/kinds/registry";
import Link from "@/lib/auth/scoped-link";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { PreviewImg } from "@/lib/preview-img";
import { Button, control, focusRing, Row, SectionHeader, Swatch, Tooltip } from "@/ui";
import { creditLine, sourceHost } from "./credit";
import { compactCount } from "./format";
import { MadeFromSections } from "./MadeFrom";
import { usePictureDetails } from "./PictureStatus";
import type { BoardCard } from "./types";

function CollapsibleText({ text, credit = false }: { text: string; credit?: boolean }) {
  const paragraph = useRef<HTMLParagraphElement>(null), id = useId();
  const [expanded, setExpanded] = useState(false), [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    const el = paragraph.current;
    if (!el || expanded) return;
    const measure = () => setOverflow(el.scrollHeight > el.clientHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, expanded]);
  return (
    <div className={credit ? "text-xs leading-relaxed text-muted-foreground" : "text-sm leading-relaxed text-foreground"}>
      <p ref={paragraph} id={id} className={cn("wrap-anywhere whitespace-pre-wrap", !expanded && (credit ? "line-clamp-2" : "line-clamp-4"))}>{text}</p>
      {overflow && <Button variant="quiet" size="sm" className="-ml-3 text-muted-foreground" aria-controls={id} aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}>{expanded ? "Less" : "More"}</Button>}
    </div>
  );
}

export function InfoPanel({ item, boards }: { item: StashItem; boards: BoardCard[] }) {
  const picture = usePictureDetails(item);
  const [allTags, setAllTags] = useState(false);
  const { sourceUrl, source } = item.provenance, domain = sourceHost(sourceUrl);
  const colours = item.colors.map(c => NearColorSchema.safeParse(c).data).filter(c => c !== undefined).slice(0, 8);
  const credit = creditLine(item.rights.attribution, sourceUrl);
  return (
    <aside data-testid="info-panel" aria-label="Item info" className="w-full min-w-0 shrink-0 lg:w-[340px]">
      <div className="space-y-block p-block wrap-anywhere lg:sticky lg:top-0 lg:max-h-dvh lg:overflow-y-auto">
        <div className="space-y-float">
          <h1 className="text-base font-medium text-balance text-white">{picture.title}</h1>
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
            {domain && sourceUrl ? (
              <ScopedAnchor href={sourceUrl} target="_blank" rel="noreferrer noopener" data-testid="info-source"
                className={cn("inline-flex min-w-0 items-center gap-0.5 rounded-row hover:text-white max-sm:min-h-11 pointer-coarse:min-h-11", focusRing)}>
                <span>{domain}</span><ArrowUpRight aria-hidden className="size-3.5 shrink-0" />
              </ScopedAnchor>
            ) : <span>{source === "stash-studio" ? "Stash House" : source}</span>}
            <span><span aria-hidden>· </span>{KIND_RENDERERS[item.kind].label}</span>
            <span><span aria-hidden>· </span>{item.rights.commercialUse ? "Commercial use OK" : "Reference only"}</span>
          </div>
          {picture.status}
        </div>
        {item.summary && <CollapsibleText text={item.summary} />}
        {colours.length > 0 && <ul aria-label="Colours" className="-mx-1 flex flex-wrap">
          {colours.map((hex, index) => (
            <li key={index}>
              <Tooltip instant label={`#${hex}`}>
                <Link href={`/search?nearColor=${hex}`} aria-label={`#${hex}`}
                  className={cn("grid size-9 place-items-center rounded-control hover:bg-gray-800 max-sm:size-11 pointer-coarse:size-11", focusRing)}>
                  <Swatch color={`#${hex}`} />
                </Link>
              </Tooltip>
            </li>
          ))}
        </ul>}
        {picture.tags.length > 0 && <div>
          {picture.automatic && <span className="sr-only">Automatic tags</span>}
          <ul aria-label="Tags" className="flex flex-wrap gap-1.5">
            {(allTags ? picture.tags : picture.tags.slice(0, 6)).map(tag => (
              <li key={tag} className="min-w-0">
                <Link href={`/search?q=${encodeURIComponent(tag)}`} data-testid="info-tag"
                  className={cn(control("secondary", "sm"), "max-w-full bg-raised py-1 text-foreground")}>{tag}</Link>
              </li>
            ))}
            {!allTags && picture.tags.length > 6 && <li>
              <Button variant="quiet" size="sm" onClick={() => setAllTags(true)}>+{picture.tags.length - 6}</Button>
            </li>}
          </ul>
        </div>}
        {boards.length > 0 && <section aria-label="Boards" className="space-y-stack">
          <SectionHeader>Boards</SectionHeader>
          <ul>
            {boards.map(board => (
              <li key={board.id} className="-mx-3">
                <Row asChild>
                  <Link href={`/b/${encodeURIComponent(board.id)}`} data-testid="info-board">
                    <span aria-hidden className="size-8 shrink-0 overflow-hidden rounded-media bg-gray-800">
                      {board.coverUrl && <PreviewImg src={board.coverUrl} sizes="32px" fallbackWidth={160} loading="lazy" alt="" className="size-full object-cover" />}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{board.title}</span>
                    <span className="text-xs text-muted-foreground tabular-nums">{compactCount(board.itemCount)}</span>
                  </Link>
                </Row>
              </li>
            ))}
          </ul>
        </section>}
        <MadeFromSections item={item} />
        {credit && <CollapsibleText text={credit} credit />}
      </div>
    </aside>
  );
}
