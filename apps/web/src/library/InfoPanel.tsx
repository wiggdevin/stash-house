"use client";
import { ArrowUpRight } from "lucide-react";
import type { StashItem } from "@stash/schema";
import { KIND_RENDERERS } from "@/kinds/registry";
import Link from "@/lib/auth/scoped-link";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { PreviewImg } from "@/lib/preview-img";
import { usePictureDetails } from "./PictureStatus";
import { creditLine } from "./credit";
import { compactCount } from "./format";
import { MadeFromSections } from "./MadeFrom";
import type { BoardCard } from "./types";

const domainOf = (url: string | null): string | null => { if (!url) return null; try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return null; } };

export function InfoPanel({ item, boards }: { item: StashItem; boards: BoardCard[] }) {
  const picture = usePictureDetails(item);
  const domain = domainOf(item.provenance.sourceUrl), source = item.provenance.source === "stash-studio" ? "Stash House" : item.provenance.source;
  const meta: [string, string][] = [["Kind", KIND_RENDERERS[item.kind].label], ...(item.provenance.run ? [["Captured", item.provenance.run] as [string, string]] : []), ...(item.assets.length ? [["Assets", `${item.assets.length} assets`] as [string, string]] : []), ["Rights", item.rights.commercialUse ? "Commercial use OK" : "Reference only"]];
  return (
    <aside data-testid="info-panel" aria-label="Item info" className="w-full shrink-0 border-t border-gray-800 px-page py-6 lg:w-[340px] lg:border-t-0 lg:border-l lg:px-6 lg:py-0">
      <div className="space-y-6 lg:sticky lg:top-0 lg:max-h-dvh lg:overflow-y-auto lg:py-6">
        <div className="space-y-2">
          {domain && item.provenance.sourceUrl ? <ScopedAnchor href={item.provenance.sourceUrl} target="_blank" rel="noreferrer noopener" data-testid="info-source" className="inline-flex items-center gap-1 border-b border-white/80 text-sm2 text-white">{domain}<ArrowUpRight aria-hidden className="size-3.5" /></ScopedAnchor> : <p className="text-sm2 text-white">{source}</p>}
          <h1 className="text-base text-white">{picture.title}</h1>{picture.status}
          {item.summary && <p className="text-sm text-muted-foreground">{item.summary}</p>}
        </div>
        <dl className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">{meta.map(([dt, dd]) => <div key={dt} className="flex gap-1"><dt className="sr-only">{dt}</dt><dd>{dd}</dd></div>)}</dl>
        {item.colors.length > 0 && <ul aria-label="Colours" className="flex -space-x-2">{item.colors.slice(0, 8).map((c) => <li key={c} title={c} className="size-8 rounded-full border-2 border-page" style={{ background: c }}><span className="sr-only">{c}</span></li>)}</ul>}
        {picture.automatic && !!picture.tags.length && <p className="text-xs text-muted-foreground">Automatic tags</p>}
        {picture.tags.length > 0 && <ul aria-label="Tags" className="flex flex-wrap gap-1.5">{picture.tags.slice(0, 24).map((t) => <li key={t}><Link href={`/search?q=${encodeURIComponent(t)}`} data-testid="info-tag" className="inline-flex h-8 items-center rounded-full bg-gray-900 px-3 text-xs text-foreground transition-colors duration-over hover:bg-gray-800">{t}</Link></li>)}</ul>}
        <section aria-labelledby="info-boards">
          <h2 id="info-boards" className="flex items-center gap-2 border-b border-gray-800 pb-3 text-sm text-white">All boards<span className="rounded-md bg-gray-800 px-1.5 text-xs text-muted-foreground">{boards.length}</span></h2>
          <ul className="mt-2 space-y-1">
            {boards.map((b) => (
              <li key={b.id}><Link href={`/b/${encodeURIComponent(b.id)}`} data-testid="info-board" className="flex items-center gap-3 rounded-lg py-1.5 text-sm text-foreground hover:text-white"><span aria-hidden className="size-7 shrink-0 overflow-hidden rounded-sm bg-gray-800">{b.coverUrl && <PreviewImg src={b.coverUrl} sizes="28px" fallbackWidth={160} loading="lazy" alt="" className="size-full object-cover" />}</span><span className="min-w-0 flex-1 truncate">{b.title}</span><span className="text-xs text-muted-foreground">{compactCount(b.itemCount)}</span></Link></li>
            ))}
          </ul>
        </section>
        <MadeFromSections item={item} />
        <p className="text-xs text-muted-foreground">{creditLine(item.rights.attribution, item.provenance.sourceUrl)}</p>
      </div>
    </aside>
  );
}
